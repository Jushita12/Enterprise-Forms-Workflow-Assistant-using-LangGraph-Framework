#!/usr/bin/env bash
# macOS / Linux: sets up .venv, installs dependencies, builds the UI if needed, starts the app.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d .venv ] || python3 -m venv .venv
./.venv/bin/python -m pip install --upgrade pip >/dev/null
./.venv/bin/python -m pip install -r backend/requirements.txt
if [ ! -f frontend/dist/index.html ]; then
  if command -v npm >/dev/null; then (cd frontend && npm install && npm run build)
  else echo "Node.js not found and no prebuilt UI; the API still runs at /docs"; fi
fi
[ -f .env ] || cp .env.example .env
cd backend
echo "Open http://localhost:8000"
exec ../.venv/bin/python -m uvicorn app.main:app --port 8000
