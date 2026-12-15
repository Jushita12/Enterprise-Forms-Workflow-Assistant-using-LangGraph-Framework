# Development mode with hot reload: API on :8000 and Vite UI on :5173 (proxying /api).
$root = Split-Path -Parent $PSScriptRoot
Start-Process powershell -ArgumentList "-NoExit","-Command","cd '$root\backend'; ..\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000"
Set-Location (Join-Path $root "frontend"); npm install; npm run dev
