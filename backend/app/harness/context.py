"""Execution context passed to every tool call and the per-turn budget."""
from __future__ import annotations

from dataclasses import dataclass, field

from app.services.errors import ExecutionLimitExceeded


@dataclass
class ExecutionContext:
    employee: dict
    conversation_id: str | None = None
    workflow_id: str | None = None
    node: str = ""
    stage: str = ""
    confirmed: bool = False
    max_tool_calls: int = 40
    tool_calls: int = 0
    retries: int = 0
    metrics: dict = field(default_factory=dict)

    @property
    def employee_id(self) -> str:
        return self.employee["id"]

    @property
    def roles(self) -> set[str]:
        return set(self.employee.get("roles", []))

    def has_permission(self, perm: str | None) -> bool:
        if not perm:
            return True
        return perm in self.employee.get("permissions", []) or "admin" in self.roles

    def count_tool_call(self) -> None:
        self.tool_calls += 1
        if self.tool_calls > self.max_tool_calls:
            raise ExecutionLimitExceeded(f"More than {self.max_tool_calls} tool calls in one turn")
