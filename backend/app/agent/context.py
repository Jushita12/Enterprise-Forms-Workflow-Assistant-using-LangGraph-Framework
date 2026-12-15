"""Context management: builds a compact, structured context for the LLM.

The current form state is always included in full (it is small and critical), while the
conversation history is cut to the last N messages. Business policy is summarised from
config rather than baked into the prompt.
"""
from __future__ import annotations

import json

from app.core import settings_store
from app.db.database import session_scope
from app.db.models import Message
from app.forms.schema import FormTemplate


def recent_history(conversation_id: str, limit: int) -> list[dict]:
    with session_scope() as s:
        rows = (s.query(Message).filter(Message.conversation_id == conversation_id)
                .order_by(Message.id.desc()).limit(limit).all())
        return [{"role": m.role, "content": m.content[:600]} for m in reversed(rows)]


def template_summary(tpl: FormTemplate) -> list[dict]:
    out = []
    for f in tpl.fields:
        if f.readonly or f.computed:
            continue
        item = {"id": f.id, "label": f.label, "type": f.type}
        if f.options:
            item["options"] = [o.value for o in f.options]
        out.append(item)
    return out


def build_context(state: dict, templates: list[FormTemplate], current: FormTemplate | None) -> dict:
    agent_cfg = settings_store.get("agent") or {}
    n = int(agent_cfg.get("context_window_messages", 8))
    employee = state.get("employee") or {}
    ctx = {
        "current_user_message": (state.get("user_input") or {}).get("text", ""),
        "conversation_history": recent_history(state["conversation_id"], n) if state.get("conversation_id") else [],
        "employee_profile": {k: employee.get(k) for k in ("id", "name", "department", "job_title", "manager_name")},
        "available_forms": [{"form_id": t.id, "name": t.name, "description": t.description} for t in templates],
        "workflow": {
            "form_id": state.get("form_id"), "stage": state.get("stage"),
            "pending_question_field": state.get("pending_field"),
            "collected_fields": state.get("fields") or {},
            "missing_fields": state.get("missing_fields") or [],
        },
        "today": state.get("today"),
    }
    if current:
        ctx["current_form_fields"] = template_summary(current)
        if current.rules_module == "leave":
            pol = settings_store.get("leave_policy") or {}
            ctx["policy_summary"] = {"leave_types": {k: v["label"] for k, v in pol.get("leave_types", {}).items()}}
    if state.get("last_tool_result"):
        ctx["last_tool_result"] = state["last_tool_result"]
    return ctx


def context_as_text(ctx: dict) -> str:
    return json.dumps(ctx, default=str, indent=1)[:12000]
