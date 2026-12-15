# Windows PowerShell: sets up .venv, installs dependencies, builds the UI if needed, starts the app.
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\start.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Test-Path ".venv")) {
    Write-Host "Creating virtual environment .venv ..."
    python -m venv .venv
}
& .\.venv\Scripts\python.exe -m pip install --upgrade pip | Out-Null
& .\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt

if (-not (Test-Path "frontend\dist\index.html")) {
    if (Get-Command npm -ErrorAction SilentlyContinue) {
        Write-Host "Building the web UI ..."
        Push-Location frontend; npm install; npm run build; Pop-Location
    } else {
        Write-Warning "Node.js not found and no prebuilt UI in frontend\dist. The API will still run at /docs."
    }
}
if (-not (Test-Path ".env")) { Copy-Item ".env.example" ".env" }

Set-Location backend
Write-Host "Open http://localhost:8000"
& ..\.venv\Scripts\python.exe -m uvicorn app.main:app --port 8000
