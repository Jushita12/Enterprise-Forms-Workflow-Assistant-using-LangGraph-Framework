"""Graph state definitions and per-run context."""
from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Any, TypedDict


class AgentState(TypedDict, total=False):
    # identity
    conversation_id: str
    employee_id: str
    employee: dict
    today: str
    # current turn
    user_input: dict
    intent: str
    intent_detail: dict
    intent_source: str
    llm_fields: dict
    response_parts: list[str]
    cards: list[dict]
    suggestions: list[str]
    changes: list[str]
    notes: list[str]
    last_error: dict | None
    # workflow
    workflow_id: str | None
    form_id: str | None
    template: dict | None
    application_id: str | None
    fields: dict
    previous_fields: dict
    computed: dict
    missing_fields: list[str]
    pending_field: str | None
    validation_errors: dict
    warnings: list[str]
    stage: str  # idle|collecting|awaiting_confirmation|confirmed|failed_submission|submitted|pending_approval|cancelled
    confirmation_status: str  # none|requested|confirmed
    submission_status: str  # none|in_progress|succeeded|failed
    pending_approval: bool
    approval: dict | None
    reference: str | None
    idempotency_key: str | None
    last_tool: str | None
    last_tool_result: dict | None
    turn: int
    clarification_turns: int


class ApprovalState(TypedDict, total=False):
    application_id: str
    employee_id: str
    conversation_id: str | None
    form_workflow_id: str | None
    workflow_id: str
    reasons: list[str]
    idempotency_key: str
    approval: dict | None
    decision: dict | None
    outcome: str
    rounds: int


@dataclass
class TurnStats:
    nodes: list[str] = field(default_factory=list)
    tool_calls: int = 0
    retries: int = 0
    validation_errors: int = 0
    clarifications: int = 0
    tokens: dict = field(default_factory=lambda: {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0})
    errors: list[str] = field(default_factory=list)


@dataclass
class RunContext:
    employee: dict
    stats: TurnStats = field(default_factory=TurnStats)
    extra: dict[str, Any] = field(default_factory=dict)


_runs: dict[str, RunContext] = {}
_lock = threading.Lock()


def register_run(key: str, ctx: RunContext) -> None:
    with _lock:
        _runs[key] = ctx


def get_run(config: dict) -> RunContext | None:
    key = (config.get("configurable") or {}).get("run_key")
    return _runs.get(key) if key else None


def drop_run(key: str) -> None:
    with _lock:
        _runs.pop(key, None)
