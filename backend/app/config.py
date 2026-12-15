"""Application configuration loaded from environment variables (.env supported)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent
load_dotenv(PROJECT_DIR / ".env")
load_dotenv(BACKEND_DIR / ".env")


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class Settings:
    app_env: str = field(default_factory=lambda: os.getenv("APP_ENV", "development"))
    database_url: str = field(
        default_factory=lambda: os.getenv("DATABASE_URL", f"sqlite:///{BACKEND_DIR / 'data' / 'app.db'}")
    )
    checkpoint_db_path: str = field(
        default_factory=lambda: os.getenv("CHECKPOINT_DB_PATH", str(BACKEND_DIR / "data" / "checkpoints.db"))
    )
    upload_dir: str = field(default_factory=lambda: os.getenv("UPLOAD_DIR", str(BACKEND_DIR / "data" / "uploads")))
    templates_dir: str = field(
        default_factory=lambda: os.getenv("FORM_TEMPLATES_DIR", str(Path(__file__).parent / "forms" / "templates"))
    )
    policies_dir: str = field(
        default_factory=lambda: os.getenv("POLICIES_DIR", str(Path(__file__).parent / "policies"))
    )
    frontend_dist: str = field(
        default_factory=lambda: os.getenv("FRONTEND_DIST", str(PROJECT_DIR / "frontend" / "dist"))
    )

    # LLM
    llm_provider: str = field(default_factory=lambda: os.getenv("LLM_PROVIDER", "openai"))
    openai_api_key: str = field(default_factory=lambda: os.getenv("OPENAI_API_KEY", ""))
    openai_base_url: str = field(default_factory=lambda: os.getenv("OPENAI_BASE_URL", ""))
    llm_model: str = field(default_factory=lambda: os.getenv("LLM_MODEL", "gpt-4o-mini"))
    llm_temperature: float = field(default_factory=lambda: float(os.getenv("LLM_TEMPERATURE", "0")))
    mock_mode_env: str = field(default_factory=lambda: os.getenv("MOCK_MODE", "auto"))

    # Execution limits
    max_agent_steps: int = field(default_factory=lambda: int(os.getenv("MAX_AGENT_STEPS", "40")))
    tool_timeout_seconds: float = field(default_factory=lambda: float(os.getenv("TOOL_TIMEOUT_SECONDS", "5")))
    tool_retry_limit: int = field(default_factory=lambda: int(os.getenv("TOOL_RETRY_LIMIT", "2")))
    context_window_messages: int = field(default_factory=lambda: int(os.getenv("CONTEXT_WINDOW_MESSAGES", "8")))

    # Clock override for demos/tests (YYYY-MM-DD)
    today_override: str = field(default_factory=lambda: os.getenv("APP_TODAY", ""))
    cors_origins: str = field(default_factory=lambda: os.getenv("CORS_ORIGINS", "http://localhost:5173"))

    @property
    def mock_mode(self) -> bool:
        # Without an API key the deterministic mode is always used.
        if not self.openai_api_key:
            return True
        return self.mock_mode_env.lower() in {"true", "1", "yes", "on"}


settings = Settings()


def reload_settings() -> Settings:
    """Re-read environment (used by tests)."""
    global settings
    new = Settings()
    settings.__dict__.update(new.__dict__)
    return settings
