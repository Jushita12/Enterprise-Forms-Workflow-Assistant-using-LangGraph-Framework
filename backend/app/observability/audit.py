"""Audit / execution log writer with redaction of personal data."""
from __future__ import annotations

import logging
import re
from typing import Any

from app.db.database import session_scope
from app.db.models import ExecutionLog

log = logging.getLogger("efa.audit")

SENSITIVE_KEYS = {"phone", "email", "contact_during_leave", "emergency_contact", "api_key", "password", "path"}
EMAIL_RE = re.compile(r"([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})")
PHONE_RE = re.compile(r"(\+?\d[\d\s-]{6,}\d)")


def _mask_str(s: str) -> str:
    s = EMAIL_RE.sub(lambda m: f"{m.group(1)}***@{m.group(2)}", s)
    s = PHONE_RE.sub(lambda m: m.group(1)[:3] + "****" + m.group(1)[-2:], s)
    return s


def redact(value: Any, key: str | None = None, depth: int = 0) -> Any:
    if depth > 6:
        return "…"
    if key and key.lower() in SENSITIVE_KEYS and value not in (None, ""):
        return "[redacted]"
    if isinstance(value, dict):
        return {k: redact(v, k, depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact(v, None, depth + 1) for v in list(value)[:50]]
    if isinstance(value, str):
        s = _mask_str(value)
        return s if len(s) <= 2000 else s[:2000] + "…"
    return value


def log_event(event_type: str, *, conversation_id: str | None = None, workflow_id: str | None = None,
              employee_id: str | None = None, node: str = "", tool_name: str = "", status: str = "ok",
              duration_ms: float = 0.0, error: str = "", payload: dict | None = None) -> None:
    if event_type in ("node", "tool_attempt"):
        from app.core import settings_store

        if not (settings_store.get("dev") or {}).get("detailed_logging", True):
            return
    try:
        with session_scope() as s:
            s.add(ExecutionLog(
                conversation_id=conversation_id, workflow_id=workflow_id, employee_id=employee_id, node=node,
                event_type=event_type, tool_name=tool_name, status=status, duration_ms=round(duration_ms, 2),
                error=error[:2000], payload=redact(payload or {})))
    except Exception as exc:  # logging must never break the workflow
        log.warning("audit log write failed: %s", exc)
