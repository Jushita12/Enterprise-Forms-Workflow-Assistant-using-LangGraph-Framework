"""Optional LLM understanding via any OpenAI-compatible API.

The LLM only *interprets* the message (intent + field values). Validation, policy,
permissions, confirmation and submission stay in code. If no API key is set, or the
call fails, the deterministic NLU is used instead.
"""
from __future__ import annotations

import logging
from typing import Literal

from pydantic import BaseModel, Field

from app.config import settings
from app.core import settings_store

log = logging.getLogger("efa.llm")

Intent = Literal["start_form", "provide_info", "edit_field", "confirm", "cancel", "save_draft", "check_balance",
                 "check_status", "list_applications", "resume_draft", "greeting", "help", "unknown"]


class FieldValue(BaseModel):
    field_id: str = Field(description="id of the form field")
    value: str = Field(description="value exactly as the employee expressed it; dates as YYYY-MM-DD")


class Analysis(BaseModel):
    intent: Intent
    form_id: str | None = Field(default=None, description="form id when starting or switching a form")
    reference: str | None = Field(default=None, description="application reference like LV-2026-00012")
    field_values: list[FieldValue] = Field(default_factory=list)


SYSTEM_PROMPT = """You interpret messages for an internal company forms assistant.
Return the employee's intent and any form field values they supplied in THIS message.
Rules:
- Only use form ids and field ids that appear in the context.
- Never invent values. Leave out fields the employee did not mention.
- Convert dates to YYYY-MM-DD using the 'today' value in the context.
- For leave, leave_type must be one of the option values.
- If the employee answers the pending question, map the answer to pending_question_field.
- 'confirm' only when the employee clearly approves submitting the previewed form."""


def llm_enabled() -> bool:
    cfg = settings_store.get("agent") or {}
    return bool(settings.openai_api_key) and not cfg.get("deterministic_mode", True)


def _client():
    from langchain_openai import ChatOpenAI

    cfg = settings_store.get("agent") or {}
    kwargs = dict(model=cfg.get("model_name") or settings.llm_model, temperature=float(cfg.get("temperature", 0)),
                  api_key=settings.openai_api_key, timeout=20, max_retries=1)
    if settings.openai_base_url:
        kwargs["base_url"] = settings.openai_base_url
    return ChatOpenAI(**kwargs)


def analyze(context_text: str) -> tuple[Analysis | None, dict]:
    """Returns (analysis or None, token usage)."""
    if not llm_enabled():
        return None, {}
    try:
        model = _client().with_structured_output(Analysis, include_raw=True)
        result = model.invoke([("system", SYSTEM_PROMPT), ("user", context_text)])
        raw = result.get("raw")
        usage = dict(getattr(raw, "usage_metadata", None) or {})
        parsed = result.get("parsed")
        return parsed, usage
    except Exception as exc:  # network, auth, schema...
        log.warning("LLM analysis failed, falling back to deterministic NLU: %s", exc)
        return None, {"error": str(exc)[:200]}
