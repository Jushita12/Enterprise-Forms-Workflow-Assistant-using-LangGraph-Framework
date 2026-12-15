# Runs the automated test suite (uses temporary databases, never touches backend\data).
$root = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $root "backend")
& ..\.venv\Scripts\python.exe -m pytest -v
