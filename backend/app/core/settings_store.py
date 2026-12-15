"""Runtime-configurable settings kept in the database (editable from the Settings page)."""
from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from app.config import settings


def _policy_file(name: str) -> dict:
    return json.loads((Path(settings.policies_dir) / name).read_text(encoding="utf-8"))


def defaults() -> dict[str, Any]:
    return {
        "agent": {
            "model_provider": "openai-compatible",
            "model_name": settings.llm_model,
            "temperature": settings.llm_temperature,
            "max_steps": settings.max_agent_steps,
            "retry_limit": settings.tool_retry_limit,
            "tool_timeout_seconds": settings.tool_timeout_seconds,
            "context_window_messages": settings.context_window_messages,
            "deterministic_mode": settings.mock_mode,
        },
        "leave_policy": _policy_file("leave_policy.json"),
        "holidays": _policy_file("holidays.json"),
        "failure_simulation": {
            "enabled": False,
            "failure_type": "service_unavailable",
            "probability": 1.0,
            "target_tools": [],
            "max_consecutive_failures": 1,
            "slow_ms": 0,
        },
        "dev": {
            "show_trace": True,
            "show_token_usage": True,
            "show_timing": True,
            "detailed_logging": True,
        },
    }


_cache: dict[str, Any] = {}


def get(key: str) -> Any:
    if key in _cache:
        return copy.deepcopy(_cache[key])
    from app.db.database import session_scope
    from app.db.models import Setting

    with session_scope() as s:
        row = s.get(Setting, key)
        value = row.value if row else defaults().get(key)
    _cache[key] = value
    return copy.deepcopy(value)


def put(key: str, value: Any) -> Any:
    from app.db.database import session_scope
    from app.db.models import Setting, utcnow

    with session_scope() as s:
        row = s.get(Setting, key)
        if row:
            row.value = value
            row.updated_at = utcnow()
        else:
            s.add(Setting(key=key, value=value))
    _cache[key] = value
    return value


def patch(key: str, partial: dict) -> Any:
    current = get(key) or {}
    current.update(partial)
    return put(key, current)


def all_settings() -> dict[str, Any]:
    return {k: get(k) for k in defaults().keys()}


def reset() -> None:
    from app.db.database import session_scope
    from app.db.models import Setting

    _cache.clear()
    with session_scope() as s:
        s.query(Setting).delete()
        for k, v in defaults().items():
            s.add(Setting(key=k, value=v))


def clear_cache() -> None:
    _cache.clear()
