"""Single source of 'today' so demos and tests can pin the date."""
from __future__ import annotations

from datetime import date, datetime

from app.config import settings

_override: date | None = None


def set_today(value: date | str | None) -> None:
    global _override
    if value is None or value == "":
        _override = None
    elif isinstance(value, str):
        _override = date.fromisoformat(value)
    else:
        _override = value


def today() -> date:
    if _override is not None:
        return _override
    if settings.today_override:
        return date.fromisoformat(settings.today_override)
    return datetime.now().date()
