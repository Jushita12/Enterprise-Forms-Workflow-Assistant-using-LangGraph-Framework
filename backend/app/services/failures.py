"""Simulated backend failures, driven by the 'failure_simulation' setting.

Settings:
  enabled                   master switch
  failure_type              api_timeout | service_unavailable | invalid_response | permission_denied |
                            database_failure | submission_timeout_after_success | approval_unavailable
  probability               0..1 chance per call
  target_tools              list of tool names (empty = every tool the type applies to)
  max_consecutive_failures  fail at most N times in a row per tool, then let one call through (0 = unlimited)
  slow_ms                   extra latency added to every tool call (applies even when failures are off)
"""
from __future__ import annotations

import random
import threading
import time

from app.core import settings_store
from app.services.errors import (
    ApprovalServiceUnavailable,
    DatabaseFailure,
    InvalidBackendResponse,
    PermissionDenied,
    ToolTimeoutError,
    TransientServiceError,
)

SUBMIT_TOOLS = {"submit_leave_application", "submit_business_form"}
READ_ONLY_SAFE = {"get_form_template"}  # local config, never fails

_lock = threading.Lock()
_consecutive: dict[str, int] = {}


def reset_counters() -> None:
    with _lock:
        _consecutive.clear()


def _cfg() -> dict:
    return settings_store.get("failure_simulation") or {}


def _applies(cfg: dict, tool: str) -> bool:
    ftype = cfg.get("failure_type")
    targets = cfg.get("target_tools") or []
    if targets and tool not in targets:
        return False
    if tool in READ_ONLY_SAFE and not targets:
        return False
    if ftype == "submission_timeout_after_success":
        return tool in SUBMIT_TOOLS
    if ftype == "approval_unavailable":
        return tool == "request_manager_approval"
    return True


def _should_fail(cfg: dict, tool: str) -> bool:
    if not cfg.get("enabled") or not _applies(cfg, tool):
        return False
    limit = int(cfg.get("max_consecutive_failures") or 0)
    with _lock:
        count = _consecutive.get(tool, 0)
        if limit and count >= limit:
            _consecutive[tool] = 0
            return False
        fail = random.random() < float(cfg.get("probability", 1.0))
        _consecutive[tool] = count + 1 if fail else 0
        return fail


def before_call(tool: str) -> None:
    cfg = _cfg()
    slow = int(cfg.get("slow_ms") or 0)
    if slow:
        time.sleep(slow / 1000)
    if cfg.get("failure_type") == "submission_timeout_after_success":
        return
    if not _should_fail(cfg, tool):
        return
    ftype = cfg.get("failure_type")
    if ftype == "api_timeout":
        raise ToolTimeoutError(f"[simulated] {tool} timed out")
    if ftype == "service_unavailable":
        raise TransientServiceError(f"[simulated] 503 Service Unavailable from {tool}")
    if ftype == "database_failure":
        raise DatabaseFailure(f"[simulated] database write failed in {tool}")
    if ftype == "permission_denied":
        raise PermissionDenied(f"[simulated] backend refused {tool} (403)")
    if ftype == "approval_unavailable":
        raise ApprovalServiceUnavailable(f"[simulated] approval service down for {tool}")
    if ftype == "invalid_response":
        raise InvalidBackendResponse(f"[simulated] malformed payload from {tool}")


def after_call(tool: str) -> None:
    """Runs after the backend has done its work: used to simulate 'timeout after success'."""
    cfg = _cfg()
    if cfg.get("failure_type") != "submission_timeout_after_success":
        return
    if _should_fail(cfg, tool):
        raise ToolTimeoutError(f"[simulated] {tool} processed the request but the response timed out")
