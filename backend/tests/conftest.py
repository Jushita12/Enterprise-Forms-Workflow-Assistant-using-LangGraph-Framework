"""Test fixtures: every test gets its own temporary database, checkpoint store and a pinned date.

Test data is created from app/db/seed.py into a temp folder, so it never touches the
development database in backend/data/.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

TODAY = "2026-12-11"  # a Friday


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'app.db'}")
    monkeypatch.setenv("CHECKPOINT_DB_PATH", str(tmp_path / "checkpoints.db"))
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setenv("OPENAI_API_KEY", "")
    monkeypatch.setenv("MOCK_MODE", "true")
    monkeypatch.setenv("FRONTEND_DIST", str(tmp_path / "no-frontend"))
    from app.config import reload_settings

    reload_settings()
    from app.core import clock, settings_store
    from app.db.database import init_engine
    from app.db.seed import reset_database

    clock.set_today(TODAY)
    init_engine()
    settings_store.clear_cache()
    reset_database(with_samples=True)
    import app.tools.definitions  # noqa: F401
    from app.agent.runtime import reset_runtime
    from app.services import failures

    failures.reset_counters()
    rt = reset_runtime(str(tmp_path / "checkpoints.db"))
    yield rt
    rt.close()
    clock.set_today(None)


class Chat:
    def __init__(self, rt, employee_id: str):
        self.rt = rt
        self.employee_id = employee_id
        self.conversation_id = rt.create_conversation(employee_id)["id"]
        self.last = None

    def say(self, text: str, **extra) -> dict:
        ui = {"kind": "message", "text": text, **extra}
        self.last = self.rt.handle(self.conversation_id, self.employee_id, ui)
        return self.last

    def act(self, action: str, **kw) -> dict:
        self.last = self.rt.handle(self.conversation_id, self.employee_id, {"kind": "action", "action": action, **kw})
        return self.last

    @property
    def text(self) -> str:
        return self.last["message"]["content"]

    @property
    def state(self) -> dict:
        return self.last["state"]

    def field(self, field_id: str):
        for r in self.state["rows"]:
            if r["id"] == field_id:
                return r["value"]
        return None

    @property
    def trace(self) -> list[str]:
        return self.last["message"]["meta"]["trace"]


@pytest.fixture()
def chat(env):
    return lambda employee_id="E1001": Chat(env, employee_id)


@pytest.fixture()
def client(env):
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c


def H(emp: str) -> dict:
    return {"X-Employee-Id": emp}
