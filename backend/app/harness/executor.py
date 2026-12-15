"""Governed tool execution: every tool call made by the agent goes through `execute_tool`.

Order of checks (nothing runs unless all pass):
  1. tool exists and is enabled          5. workflow stage allows the tool
  2. input matches the schema            6. explicit confirmation for sensitive tools
  3. caller has the permission           7. idempotency (side-effecting tools run at most once per key)
  4. caller owns the data being touched  8. execute with timeout + bounded retries, validate output
"""
from __future__ import annotations

import concurrent.futures as cf
import time
from dataclasses import dataclass, field
from typing import Any

from pydantic import ValidationError

from app.core import settings_store
from app.db.database import session_scope
from app.db.models import ToolInvocation
from app.harness.context import ExecutionContext
from app.harness.registry import tool_registry
from app.observability.audit import log_event
from app.services import failures
from app.services.errors import (
    ConfirmationRequired,
    ExecutionLimitExceeded,
    InvalidBackendResponse,
    NotFound,
    PermissionDenied,
    ServiceError,
    ToolTimeoutError,
    ValidationFailure,
    WorkflowStateError,
)

_pool = cf.ThreadPoolExecutor(max_workers=8, thread_name_prefix="tool")


@dataclass
class ToolResult:
    ok: bool
    tool: str
    output: dict = field(default_factory=dict)
    error_code: str = ""
    error: str = ""
    user_message: str = ""
    retryable: bool = False
    attempts: int = 0
    duration_ms: float = 0.0
    cached: bool = False

    def as_dict(self) -> dict:
        return {"ok": self.ok, "tool": self.tool, "output": self.output, "error_code": self.error_code,
                "error": self.error, "attempts": self.attempts, "duration_ms": round(self.duration_ms, 1),
                "cached": self.cached}


def _blocked(name: str, ctx: ExecutionContext, exc: ServiceError, args: Any, started: float) -> ToolResult:
    tool_registry.bump(name, "blocked", "blocked")
    log_event("tool_blocked", conversation_id=ctx.conversation_id, workflow_id=ctx.workflow_id,
              employee_id=ctx.employee_id, node=ctx.node, tool_name=name, status="blocked",
              error=f"{exc.code}: {exc}", payload={"input": args})
    return ToolResult(ok=False, tool=name, error_code=exc.code, error=str(exc), user_message=exc.user_message,
                      duration_ms=(time.perf_counter() - started) * 1000)


def execute_tool(name: str, args: dict, ctx: ExecutionContext) -> ToolResult:
    started = time.perf_counter()
    agent_cfg = settings_store.get("agent") or {}
    spec = tool_registry.get(name)
    log_event("tool_attempt", conversation_id=ctx.conversation_id, workflow_id=ctx.workflow_id,
              employee_id=ctx.employee_id, node=ctx.node, tool_name=name, status="started", payload={"input": args})
    if spec is None or not spec.enabled:
        return _blocked(name, ctx, NotFound(f"Tool '{name}' is not registered or disabled"), args, started)
    try:
        ctx.count_tool_call()
    except ExecutionLimitExceeded as exc:
        return _blocked(name, ctx, exc, args, started)
    tool_registry.bump(name, "calls")

    # 2. input validation
    try:
        parsed = spec.input_model.model_validate(args)
    except ValidationError as exc:
        return _blocked(name, ctx, ValidationFailure(f"Invalid input: {exc.errors()[:3]}"), args, started)

    # 3. permission
    if not ctx.has_permission(spec.permission):
        return _blocked(name, ctx, PermissionDenied(f"Missing permission '{spec.permission}'"), args, started)

    # 4. ownership
    if spec.owner_field:
        owner = getattr(parsed, spec.owner_field, None)
        if owner and owner != ctx.employee_id and not (ctx.roles & spec.cross_employee_roles):
            return _blocked(name, ctx, PermissionDenied(
                f"Employee {ctx.employee_id} may not act on data of {owner}"), args, started)

    # 5. workflow state
    if spec.allowed_stages and ctx.stage not in spec.allowed_stages:
        return _blocked(name, ctx, WorkflowStateError(
            f"Tool '{name}' not allowed in stage '{ctx.stage}'"), args, started)

    # 6. confirmation
    if spec.requires_confirmation and not ctx.confirmed:
        return _blocked(name, ctx, ConfirmationRequired("Explicit employee confirmation missing"), args, started)

    # custom preconditions (e.g. form must be complete and valid)
    if spec.precondition:
        try:
            spec.precondition(parsed, ctx)
        except ServiceError as exc:
            return _blocked(name, ctx, exc, args, started)

    # 7. idempotency
    idem_key = getattr(parsed, spec.idempotency_field, None) if spec.idempotency_field else None
    if spec.side_effect and idem_key:
        with session_scope() as s:
            prior = s.get(ToolInvocation, f"{name}:{idem_key}")
            if prior:
                log_event("tool_deduplicated", conversation_id=ctx.conversation_id, workflow_id=ctx.workflow_id,
                          employee_id=ctx.employee_id, node=ctx.node, tool_name=name, status="ok",
                          payload={"idempotency_key": idem_key})
                return ToolResult(ok=True, tool=name, output=prior.result, attempts=0, cached=True,
                                  duration_ms=(time.perf_counter() - started) * 1000)

    # 8. execution with timeout and retries
    timeout = spec.timeout_seconds or float(agent_cfg.get("tool_timeout_seconds", 5))
    retries = spec.max_retries if spec.max_retries is not None else int(agent_cfg.get("retry_limit", 2))
    attempt = 0
    last_exc: ServiceError | None = None
    while attempt <= retries:
        attempt += 1
        t0 = time.perf_counter()
        try:
            def run():
                failures.before_call(name)
                out = spec.func(parsed, ctx)
                failures.after_call(name)
                return out

            future = _pool.submit(run)
            try:
                raw = future.result(timeout=timeout)
            except cf.TimeoutError:
                raise ToolTimeoutError(f"{name} exceeded {timeout:.1f}s timeout")
            try:
                output = spec.output_model.model_validate(raw).model_dump(mode="json")
            except ValidationError as exc:
                raise InvalidBackendResponse(f"Output schema mismatch: {exc.errors()[:2]}")
            dur = (time.perf_counter() - started) * 1000
            if spec.side_effect and idem_key:
                with session_scope() as s:
                    if not s.get(ToolInvocation, f"{name}:{idem_key}"):
                        s.add(ToolInvocation(idempotency_key=f"{name}:{idem_key}", tool_name=name, result=output))
            tool_registry.bump(name, "ok", "ok")
            log_event("tool_success", conversation_id=ctx.conversation_id, workflow_id=ctx.workflow_id,
                      employee_id=ctx.employee_id, node=ctx.node, tool_name=name, status="ok",
                      duration_ms=(time.perf_counter() - t0) * 1000,
                      payload={"output": output, "attempt": attempt})
            return ToolResult(ok=True, tool=name, output=output, attempts=attempt, duration_ms=dur)
        except ServiceError as exc:
            last_exc = exc
        except Exception as exc:  # unexpected bug inside a tool: not retried
            last_exc = ServiceError(f"Unexpected error: {exc!r}")
        log_event("tool_error", conversation_id=ctx.conversation_id, workflow_id=ctx.workflow_id,
                  employee_id=ctx.employee_id, node=ctx.node, tool_name=name, status="error",
                  duration_ms=(time.perf_counter() - t0) * 1000, error=f"{last_exc.code}: {last_exc}",
                  payload={"attempt": attempt, "retryable": last_exc.retryable})
        if not last_exc.retryable or attempt > retries:
            break
        ctx.retries += 1
        log_event("tool_retry", conversation_id=ctx.conversation_id, workflow_id=ctx.workflow_id,
                  employee_id=ctx.employee_id, node=ctx.node, tool_name=name, status="retry",
                  payload={"next_attempt": attempt + 1})
        time.sleep(min(0.05 * (2 ** (attempt - 1)), 0.5))

    tool_registry.bump(name, "errors", "error")
    assert last_exc is not None
    return ToolResult(ok=False, tool=name, error_code=last_exc.code, error=str(last_exc),
                      user_message=last_exc.user_message, retryable=last_exc.retryable, attempts=attempt,
                      duration_ms=(time.perf_counter() - started) * 1000)
