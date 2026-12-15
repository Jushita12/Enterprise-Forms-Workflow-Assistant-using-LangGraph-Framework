"""FastAPI application entry point.

Run:  uvicorn app.main:app --reload --port 8000   (from the backend folder)
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.config import settings
from app.services.errors import (
    ConfirmationRequired,
    NotFound,
    PermissionDenied,
    ServiceError,
    ValidationFailure,
    WorkflowStateError,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    from app.db.database import init_engine
    from app.db.seed import ensure_initialised
    import app.tools.definitions  # noqa: F401  (registers tools)
    from app.agent.runtime import get_runtime

    init_engine()
    ensure_initialised()
    get_runtime()
    yield


app = FastAPI(
    title="Enterprise Forms & Workflow Assistant API",
    version="1.0.0",
    description="LangGraph-based forms assistant. Development/demo environment with mock authentication "
                "(send the X-Employee-Id header).",
    lifespan=lifespan,
)
app.add_middleware(CORSMiddleware, allow_origins=[o.strip() for o in settings.cors_origins.split(",") if o.strip()],
                   allow_credentials=False, allow_methods=["*"], allow_headers=["*"])


@app.exception_handler(ServiceError)
async def service_error_handler(request: Request, exc: ServiceError):
    status = 500
    if isinstance(exc, PermissionDenied):
        status = 403
    elif isinstance(exc, NotFound):
        status = 404
    elif isinstance(exc, (ValidationFailure,)):
        status = 422
    elif isinstance(exc, (WorkflowStateError, ConfirmationRequired)):
        status = 409
    elif exc.retryable:
        status = 503
    return JSONResponse(status_code=status, content={"detail": str(exc), "code": exc.code})


from app.api.routes_admin import router as admin_router  # noqa: E402
from app.api.routes_apps import router as apps_router  # noqa: E402
from app.api.routes_core import router as core_router  # noqa: E402

app.include_router(core_router)
app.include_router(apps_router)
app.include_router(admin_router)

_dist = Path(settings.frontend_dist)
if _dist.exists() and (_dist / "index.html").exists():
    app.mount("/assets", StaticFiles(directory=_dist / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    async def spa(path: str):
        if path.startswith("api/") or path in ("docs", "redoc", "openapi.json"):
            return JSONResponse(status_code=404, content={"detail": "Not found"})
        target = _dist / path
        if path and target.is_file():
            return FileResponse(target)
        return FileResponse(_dist / "index.html")
else:
    @app.get("/", include_in_schema=False)
    async def root():
        return {"message": "API is running. Build the frontend (see README) or open /docs."}
