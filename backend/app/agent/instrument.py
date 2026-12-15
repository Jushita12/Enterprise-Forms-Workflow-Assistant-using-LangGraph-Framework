"""Node instrumentation: execution logging, timing and current-node tracking."""
from __future__ import annotations

import functools
import time

from langgraph.errors import GraphBubbleUp
from langgraph.types import Command

from app.agent.state import get_run
from app.db.database import session_scope
from app.db.models import Workflow, utcnow
from app.observability.audit import log_event


def _set_current_node(workflow_id: str | None, node: str, stage: str | None) -> None:
    if not workflow_id:
        return
    try:
        with session_scope() as s:
            wf = s.get(Workflow, workflow_id)
            if wf:
                wf.current_node = node
                if stage:
                    wf.stage = stage
                wf.updated_at = utcnow()
    except Exception:
        pass


def instrumented(name: str):
    def deco(fn):
        @functools.wraps(fn)
        def wrapper(state, config):
            t0 = time.perf_counter()
            run = get_run(config)
            try:
                result = fn(state, config)
            except GraphBubbleUp:
                log_event("node_interrupt", conversation_id=state.get("conversation_id"),
                          workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"), node=name,
                          status="paused", duration_ms=(time.perf_counter() - t0) * 1000,
                          payload={"stage": state.get("stage")})
                _set_current_node(state.get("workflow_id"), name, None)
                raise
            except Exception as exc:
                log_event("node_error", conversation_id=state.get("conversation_id"),
                          workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"), node=name,
                          status="error", duration_ms=(time.perf_counter() - t0) * 1000, error=repr(exc))
                if run:
                    run.stats.errors.append(f"{name}: {exc}")
                raise
            update = result.update if isinstance(result, Command) else (result or {})
            update = update or {}
            wf = update.get("workflow_id") or state.get("workflow_id")
            stage = update.get("stage") or state.get("stage")
            log_event("node", conversation_id=state.get("conversation_id"), workflow_id=wf,
                      employee_id=state.get("employee_id"), node=name, status="ok",
                      duration_ms=(time.perf_counter() - t0) * 1000,
                      payload={"stage": stage, "intent": update.get("intent") or state.get("intent")})
            if run:
                run.stats.nodes.append(name)
            _set_current_node(wf, name, stage)
            return result

        return wrapper

    return deco
