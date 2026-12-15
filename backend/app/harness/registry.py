"""Central tool registry. Every backend capability the agent can use is declared here
with its schema, permission and execution policy."""
from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Any, Callable

from pydantic import BaseModel


@dataclass
class ToolSpec:
    name: str
    description: str
    input_model: type[BaseModel]
    output_model: type[BaseModel]
    func: Callable[[BaseModel, Any], dict]
    permission: str | None = None
    # Name of the input field identifying whose data is touched. Must match the caller
    # unless the caller holds one of `cross_employee_roles`.
    owner_field: str | None = "employee_id"
    cross_employee_roles: set[str] = field(default_factory=lambda: {"admin"})
    requires_confirmation: bool = False
    side_effect: bool = False
    allowed_stages: set[str] | None = None
    idempotency_field: str | None = None
    timeout_seconds: float | None = None  # None = use agent setting
    max_retries: int | None = None  # None = use agent setting
    precondition: Callable[[BaseModel, Any], None] | None = None
    enabled: bool = True
    # runtime stats
    stats: dict = field(default_factory=lambda: {"calls": 0, "ok": 0, "errors": 0, "blocked": 0, "last_status": "idle"})

    def describe(self) -> dict:
        return {
            "name": self.name, "description": self.description, "permission": self.permission,
            "requires_confirmation": self.requires_confirmation, "side_effect": self.side_effect,
            "allowed_stages": sorted(self.allowed_stages) if self.allowed_stages else None,
            "timeout_seconds": self.timeout_seconds, "max_retries": self.max_retries, "enabled": self.enabled,
            "input_schema": self.input_model.model_json_schema(),
            "output_schema": self.output_model.model_json_schema(), "stats": dict(self.stats),
            "error_handling": "retry transient errors with backoff; never retry validation/permission errors",
        }


class ToolRegistry:
    def __init__(self):
        self._tools: dict[str, ToolSpec] = {}
        self._lock = threading.Lock()

    def register(self, spec: ToolSpec) -> ToolSpec:
        self._tools[spec.name] = spec
        return spec

    def get(self, name: str) -> ToolSpec | None:
        return self._tools.get(name)

    def all(self) -> list[ToolSpec]:
        return list(self._tools.values())

    def bump(self, name: str, key: str, status: str | None = None) -> None:
        with self._lock:
            spec = self._tools.get(name)
            if spec:
                spec.stats[key] = spec.stats.get(key, 0) + 1
                if status:
                    spec.stats["last_status"] = status


tool_registry = ToolRegistry()
