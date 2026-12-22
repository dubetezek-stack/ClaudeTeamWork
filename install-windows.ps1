#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition

# Enrich PATH with standard Windows Node.js & Claude CLI install locations
$ExtraPaths = @(
  "$env:ProgramFiles\nodejs",
  "$env:LOCALAPPDATA\Programs\nodejs",
  "$env:APPDATA\npm",
  "$env:USERPROFILE\.local\bin",
  "$env:LOCALAPPDATA\Programs\claude",
  "$env:USERPROFILE\.claude\local"
)
foreach ($p in $ExtraPaths) {
  if ($p -and (Test-Path $p) -and ($env:Path -notlike "*$p*")) {
    $env:Path = "$p;$env:Path"
  }
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Host "[claude-teamwork] Error: Node.js (v18+) was not found on this Windows PC." -ForegroundColor Red
  Write-Host "Install Node.js LTS via:" -ForegroundColor Yellow
  Write-Host "  winget install OpenJS.NodeJS.LTS"
  Write-Host "or download from https://nodejs.org/ and re-run install-windows.ps1."
  exit 1
}

$DistServer = Join-Path $ScriptDir "dist\server.cjs"
$DistApp = Join-Path $ScriptDir "dist\app.html"
$PkgJson = Join-Path $ScriptDir "package.json"

if ((-not (Test-Path $DistServer)) -or (-not (Test-Path $DistApp))) {
  if (Test-Path $PkgJson) {
    Write-Host "[claude-teamwork] Prebuilt dist\ not found; running npm install & build..." -ForegroundColor Cyan
    Push-Location $ScriptDir
    try {
      & npm install
      if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
      & npm run build
      if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    } finally {
      Pop-Location
    }
  } else {
    Write-Host "[claude-teamwork] Error: Prebuilt dist\server.cjs or dist\app.html is missing." -ForegroundColor Red
    exit 1
  }
}

$InstallScript = Join-Path $ScriptDir "install.mjs"
& node $InstallScript @args
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

$ClaudeCmd = Get-Command claude -ErrorAction SilentlyContinue
if (-not $ClaudeCmd) {
  Write-Host ""
  Write-Host "[Tip] Claude Code CLI ('claude') was not detected yet on this Windows PC." -ForegroundColor Yellow
  Write-Host "      Install it in PowerShell with:"
  Write-Host "        irm https://claude.ai/install.ps1 | iex"
  Write-Host "      (or via npm: npm install -g @anthropic-ai/claude-code)"
  Write-Host "      Then run 'claude' once in PowerShell/Terminal to sign in with your Claude account."
}
