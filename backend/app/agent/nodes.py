"""LangGraph nodes for the conversation workflow.

Each node does one job and returns a partial state update. Routing between nodes is
done by the conditional-edge functions at the bottom of this module.
"""
from __future__ import annotations

import uuid
from datetime import date

from langgraph.types import Command, interrupt

from app.agent import llm, nlu
from app.agent.context import build_context, context_as_text
from app.agent.instrument import instrumented
from app.agent.state import AgentState, get_run
from app.core import clock, settings_store
from app.db.database import session_scope
from app.db.models import Workflow, new_id, utcnow
from app.forms import engine, leave_rules
from app.forms.registry import registry as template_registry
from app.forms.schema import FormTemplate
from app.harness.context import ExecutionContext
from app.harness.executor import ToolResult, execute_tool
from app.observability.audit import log_event
from app.services.calendar import holiday_map

ACTIVE_STAGES = {"collecting", "awaiting_confirmation", "confirmed", "failed_submission"}
FORM_RESET = {
    "form_id": None, "template": None, "application_id": None, "fields": {}, "computed": {}, "missing_fields": [],
    "pending_field": None, "validation_errors": {}, "warnings": [], "stage": "idle", "confirmation_status": "none",
    "submission_status": "none", "pending_approval": False, "approval": None, "reference": None,
    "idempotency_key": None, "workflow_id": None, "clarification_turns": 0,
}


# ------------------------------------------------------------------ helpers
def call_tool(name: str, args: dict, state: AgentState, config, node: str, *, stage: str | None = None,
              confirmed: bool | None = None) -> ToolResult:
    run = get_run(config)
    agent_cfg = settings_store.get("agent") or {}
    ctx = ExecutionContext(
        employee=run.employee, conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
        node=node, stage=stage or state.get("stage") or "idle",
        confirmed=confirmed if confirmed is not None else state.get("confirmation_status") == "confirmed",
        max_tool_calls=int(agent_cfg.get("max_steps", 40)), tool_calls=run.stats.tool_calls)
    result = execute_tool(name, args, ctx)
    run.stats.tool_calls = ctx.tool_calls
    run.stats.retries += ctx.retries
    return result


def tpl_of(state: AgentState) -> FormTemplate | None:
    t = state.get("template")
    return FormTemplate.model_validate(t) if t else None


def user_fields(tpl: FormTemplate, fields: dict) -> dict:
    return {k: v for k, v in fields.items()
            if (f := tpl.field(k)) and not f.readonly and not f.computed and v not in (None, "", [])}


def add(parts: list | None, text: str) -> list:
    return [*(parts or []), text]


def _err(result: ToolResult, node: str) -> dict:
    return {"node": node, "tool": result.tool, "code": result.error_code, "message": result.error,
            "user_message": result.user_message, "retryable": result.retryable}


def _create_workflow(state: AgentState, form_id: str, kind: str = "form") -> str:
    wid = new_id("wf_")
    with session_scope() as s:
        s.add(Workflow(id=wid, kind=kind, conversation_id=state.get("conversation_id"),
                       employee_id=state["employee_id"], form_id=form_id, status="active", stage="collecting",
                       current_node="select_workflow"))
    log_event("workflow_started", conversation_id=state.get("conversation_id"), workflow_id=wid,
              employee_id=state["employee_id"], node="select_workflow", payload={"form_id": form_id})
    return wid


def set_workflow_status(workflow_id: str | None, status: str, error: str = "", stage: str = "",
                        application_id: str | None = None) -> None:
    if not workflow_id:
        return
    with session_scope() as s:
        wf = s.get(Workflow, workflow_id)
        if not wf:
            return
        wf.status = status
        if error:
            wf.error = error
        if stage:
            wf.stage = stage
        if application_id:
            wf.application_id = application_id
        wf.updated_at = utcnow()
        if status in ("completed", "cancelled"):
            wf.ended_at = utcnow()


def _fmt(tpl: FormTemplate, field_id: str, value) -> str:
    f = tpl.field(field_id)
    return engine.display_value(f, value) if f else str(value)


def _question(tpl: FormTemplate, field_id: str) -> str:
    f = tpl.field(field_id)
    if not f:
        return "Could you give me a bit more detail?"
    return f.question or f"What is the {f.label.lower()}?"


def _suggestions_for(tpl: FormTemplate, field_id: str | None, employee: dict) -> list[str]:
    f = tpl.field(field_id) if field_id else None
    if not f:
        return []
    if f.options:
        return [o.label for o in f.options][:7]
    if f.type == "date":
        return ["Tomorrow", "Next Monday"]
    if f.id == "contact_during_leave":
        return [f"Use my profile phone ({employee.get('phone', '')})", employee.get("email", "")]
    if f.id == "vendor_name":
        return ["No preference"]
    if f.type == "file":
        return []
    return []


# ------------------------------------------------------------------ nodes
@instrumented("receive_input")
def receive_input(state: AgentState, config) -> dict:
    return {"response_parts": [], "cards": [], "suggestions": [], "changes": [], "notes": [], "last_error": None,
            "intent": None, "intent_detail": {}, "llm_fields": {}, "turn": (state.get("turn") or 0) + 1,
            "today": clock.today().isoformat(), "stage": state.get("stage") or "idle",
            "fields": state.get("fields") or {}, "computed": state.get("computed") or {}}


@instrumented("load_employee_context")
def load_employee_context(state: AgentState, config) -> dict:
    run = get_run(config)
    res = call_tool("get_employee_profile", {"employee_id": run.employee["id"]}, state, config, "load_employee_context")
    if not res.ok:
        return {"last_error": _err(res, "load_employee_context"), "employee": run.employee}
    return {"employee": res.output, "employee_id": res.output["id"], "last_tool": "get_employee_profile"}


@instrumented("classify_intent")
def classify_intent(state: AgentState, config) -> dict:
    templates = [t for t in template_registry.all().values()]
    intent, detail = nlu.classify(state.get("user_input") or {}, state, templates)
    source = "rules"
    llm_fields: dict = {}
    ui = state.get("user_input") or {}
    if ui.get("kind") == "message" and llm.llm_enabled():
        current = tpl_of(state)
        analysis, usage = llm.analyze(context_as_text(build_context(state, templates, current)))
        run = get_run(config)
        for k in ("input_tokens", "output_tokens", "total_tokens"):
            run.stats.tokens[k] += int(usage.get(k, 0) or 0)
        if analysis is not None:
            source = "llm"
            llm_intent = analysis.intent
            # Confirmation is never inferred by the model alone.
            if llm_intent == "confirm" and intent != "confirm":
                llm_intent = "provide_info" if state.get("form_id") else "unknown"
            if intent == "confirm":
                llm_intent = "confirm"
            known = {t.id for t in templates}
            if llm_intent == "start_form" and analysis.form_id in known:
                detail = {"form_id": analysis.form_id}
            elif llm_intent == "start_form":
                llm_intent = intent
            if llm_intent == "check_status" and analysis.reference:
                detail = {"reference": analysis.reference.upper()}
            intent = llm_intent
            llm_fields = {fv.field_id: fv.value for fv in analysis.field_values}
            log_event("llm_call", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
                      employee_id=state.get("employee_id"), node="classify_intent", status="ok",
                      payload={"usage": usage, "intent": intent, "fields": list(llm_fields)})
    if intent == "provide_info" and ui.get("action") == "edit":
        intent = "edit_field"
    log_event("intent_classified", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
              employee_id=state.get("employee_id"), node="classify_intent",
              payload={"intent": intent, "detail": detail, "source": source})
    return {"intent": intent, "intent_detail": detail, "intent_source": source, "llm_fields": llm_fields}


@instrumented("select_workflow")
def select_workflow(state: AgentState, config) -> dict:
    intent = state.get("intent")
    detail = state.get("intent_detail") or {}
    stage = state.get("stage") or "idle"
    active = bool(state.get("form_id")) and stage in ACTIVE_STAGES
    parts = state.get("response_parts") or []
    tpl = tpl_of(state)

    if intent == "cancel":
        if not active:
            return {"response_parts": add(parts, "There's no form in progress to cancel. What would you like to do?"),
                    "suggestions": ["Apply for leave", "Check my leave balance"]}
        if state.get("application_id"):
            from app.services.mock_backend import get_backend
            try:
                get_backend().applications.cancel(state["employee_id"], state["application_id"])
            except Exception:
                pass
        set_workflow_status(state.get("workflow_id"), "cancelled", stage="cancelled")
        log_event("workflow_cancelled", conversation_id=state.get("conversation_id"),
                  workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"), node="select_workflow")
        name = tpl.name if tpl else "form"
        return {**FORM_RESET, "stage": "cancelled",
                "response_parts": add(parts, f"Okay, I've cancelled your {name}. Nothing was submitted."),
                "suggestions": ["Apply for leave", "Submit a business request", "Check my leave balance"]}

    if intent == "save_draft":
        if not active or not tpl:
            return {"response_parts": add(parts, "There's no form in progress to save right now.")}
        res = call_tool("save_draft", {
            "employee_id": state["employee_id"], "form_id": tpl.id, "data": state.get("fields") or {},
            "computed": state.get("computed") or {}, "application_id": state.get("application_id"),
            "conversation_id": state.get("conversation_id"), "workflow_id": state.get("workflow_id"),
            "status": "Draft"}, state, config, "select_workflow")
        if not res.ok:
            return {"last_error": _err(res, "select_workflow")}
        set_workflow_status(state.get("workflow_id"), "paused", stage="draft_saved")
        return {"application_id": res.output["id"], "last_tool": "save_draft",
                "response_parts": add(parts, f"Saved your {tpl.name} as a draft. Come back any time: open it from "
                                             "My Applications or just say \"continue my draft\"."),
                "suggestions": ["Continue my draft", "Check my leave balance"]}

    if intent == "resume_draft":
        res = call_tool("get_draft", {"employee_id": state["employee_id"],
                                      "application_id": detail.get("application_id"),
                                      "form_id": detail.get("form_id")}, state, config, "select_workflow")
        if not res.ok:
            return {"last_error": _err(res, "select_workflow")}
        draft = res.output.get("draft")
        if not draft or draft.get("status") not in ("Draft", "Awaiting Confirmation", "Failed"):
            return {"response_parts": add(parts, "I couldn't find a saved draft to continue. Would you like to start "
                                                 "a new application?"),
                    "suggestions": ["Apply for leave", "Request system access", "Submit an expense claim"]}
        wid = draft.get("workflow_id")
        with session_scope() as s:
            wf = s.get(Workflow, wid) if wid else None
            if wf is None or wf.status in ("completed", "cancelled"):
                wid = None
        if wid is None:
            wid = _create_workflow(state, draft["form_id"])
        else:
            set_workflow_status(wid, "active", stage="collecting")
        log_event("draft_resumed", conversation_id=state.get("conversation_id"), workflow_id=wid,
                  employee_id=state["employee_id"], node="select_workflow",
                  payload={"application_id": draft["id"], "form_id": draft["form_id"]})
        return {**FORM_RESET, "form_id": draft["form_id"], "application_id": draft["id"],
                "fields": draft.get("data") or {}, "computed": draft.get("computed") or {}, "workflow_id": wid,
                "stage": "collecting", "notes": ["resumed"],
                "response_parts": add(parts, f"Welcome back. I've restored your {draft['form_name']} draft.")}

    # start_form
    form_id = detail.get("form_id")
    if active and form_id == state.get("form_id"):
        return {}  # already working on it: treat the message as more information
    update = {**FORM_RESET, "form_id": form_id, "stage": "collecting"}
    if active and tpl:
        update["response_parts"] = add(parts, f"No problem. Your {tpl.name} is saved as a draft, so you can "
                                              "come back to it later.")
        set_workflow_status(state.get("workflow_id"), "paused", stage="draft_saved")
    return update


@instrumented("load_template")
def load_template(state: AgentState, config) -> dict:
    form_id = state.get("form_id")
    current = state.get("template")
    if current and current.get("id") == form_id:
        tpl = FormTemplate.model_validate(current)
        return {"fields": engine.prefill(tpl, state.get("employee") or {}, state.get("fields") or {})}
    res = call_tool("get_form_template", {"form_id": form_id}, state, config, "load_template")
    if not res.ok:
        msg = res.user_message
        if res.error_code == "permission_denied":
            known = template_registry.get(form_id)
            name = known.name if known else "this form"
            msg = (f"I'm sorry, your profile doesn't have access to the {name} form, so I can't start it for you. "
                   "If you need it, please ask your manager or the IT service desk.")
        set_workflow_status(state.get("workflow_id"), "failed", error=res.error)
        return {**FORM_RESET, "last_error": None,
                "response_parts": add(state.get("response_parts"), msg),
                "suggestions": ["Apply for leave", "Check my leave balance"], "notes": ["template_blocked"]}
    tpl = FormTemplate.model_validate(res.output["template"])
    update = {"template": res.output["template"], "last_tool": "get_form_template",
              "fields": engine.prefill(tpl, state.get("employee") or {}, state.get("fields") or {})}
    if not state.get("workflow_id"):
        update["workflow_id"] = _create_workflow(state, tpl.id)
    return update


@instrumented("extract_slots")
def extract_slots(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    if not tpl:
        return {}
    today = date.fromisoformat(state.get("today") or clock.today().isoformat())
    policy = settings_store.get("leave_policy") or {}
    calendar = {"weekend_days": policy.get("weekend_days", [5, 6]), "holidays": set(holiday_map())}
    ui = state.get("user_input") or {}
    if state.get("intent") == "resume_draft" or (state.get("intent_detail") or {}).get("retry"):
        return {"changes": [], "validation_errors": {}, "previous_fields": dict(state.get("fields") or {})}
    raw, notes = nlu.extract(tpl, ui, state, today, state.get("employee") or {}, calendar)
    for k, v in (state.get("llm_fields") or {}).items():  # LLM values win when present
        if tpl.field(k):
            raw[k] = v
    fields = dict(state.get("fields") or {})
    previous = dict(fields)
    errors: dict[str, str] = {}
    changes: list[str] = []
    out_notes = list(state.get("notes") or []) + notes
    text = (ui.get("text") or "").lower()
    if nlu.re.search(r"\b(on behalf of|for my colleague|for (another|other) employee|for someone else|for [A-Z]\d{4})\b",
                     ui.get("text") or "", nlu.re.I):
        out_notes.append("other_employee")
    for fid, value in raw.items():
        f = tpl.field(fid)
        if not f:
            continue
        if f.readonly or f.computed:
            out_notes.append("readonly_attempt")
            continue
        coerced, err = engine.coerce_value(f, value, today)
        if err:
            errors[fid] = err
            continue
        if coerced is None:
            continue
        if fields.get(fid) != coerced:
            fields[fid] = coerced
            changes.append(fid)
    update = {"fields": fields, "changes": changes, "notes": out_notes, "previous_fields": previous,
              "validation_errors": errors}
    if changes and state.get("stage") in ("awaiting_confirmation", "failed_submission"):
        update["stage"] = "collecting"
        update["confirmation_status"] = "none"
    if changes:
        log_event("slots_extracted", conversation_id=state.get("conversation_id"),
                  workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"), node="extract_slots",
                  payload={"changed": changes, "text_len": len(text)})
    return update


@instrumented("validate_fields")
def validate_fields(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    if not tpl:
        return {}
    today = date.fromisoformat(state.get("today") or clock.today().isoformat())
    fields = dict(state.get("fields") or {})
    previous = state.get("previous_fields") or {}
    changes = list(state.get("changes") or [])
    errors = dict(state.get("validation_errors") or {})
    # Validate changed fields first; an invalid new value is rolled back so the latest *valid* value is kept.
    for fid in list(changes):
        f = tpl.field(fid)
        err = engine.validate_field(f, fields.get(fid), fields, today)
        if err:
            errors[fid] = err
            if previous.get(fid) not in (None, "") and engine.validate_field(f, previous.get(fid), fields, today) is None:
                fields[fid] = previous[fid]
            else:
                fields.pop(fid, None)
            changes.remove(fid)
    for fid, err in engine.validate_all(tpl, fields, state.get("computed") or {}, today).items():
        errors.setdefault(fid, err)
    run = get_run(config)
    if errors:
        run.stats.validation_errors += len(errors)
        log_event("validation", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
                  employee_id=state.get("employee_id"), node="validate_fields", status="invalid",
                  payload={"errors": errors})
    return {"fields": fields, "validation_errors": errors, "changes": changes}


@instrumented("check_business_rules")
def check_business_rules(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    if not tpl:
        return {}
    fields = dict(state.get("fields") or {})
    errors = dict(state.get("validation_errors") or {})
    computed: dict = {}
    warnings: list[str] = []
    employee = state.get("employee") or {}
    if tpl.rules_module == "leave":
        start, end = leave_rules.parse_dates(fields)
        lt = fields.get("leave_type")
        if start and end and end < start:
            errors.setdefault("end_date", "The start date cannot be after the end date. Which dates did you mean?")
        elif start and end and not ({"start_date", "end_date"} & set(errors)):
            days = call_tool("calculate_leave_days", {"start_date": str(start), "end_date": str(end)}, state, config,
                             "check_business_rules")
            if not days.ok:
                return {"last_error": _err(days, "check_business_rules")}
            computed["leave_days"] = days.output["working_days"]
            policy_out = balance_out = None
            conflicts_out: list = []
            if lt:
                pol = call_tool("check_leave_policy", {"employee_id": state["employee_id"], "leave_type": lt,
                                                       "start_date": str(start), "end_date": str(end),
                                                       "leave_days": days.output["working_days"]},
                                state, config, "check_business_rules")
                if not pol.ok:
                    return {"last_error": _err(pol, "check_business_rules")}
                policy_out = pol.output
                if policy_out.get("requires_balance"):
                    bal = call_tool("get_leave_balance", {"employee_id": state["employee_id"]}, state, config,
                                    "check_business_rules")
                    if not bal.ok:
                        return {"last_error": _err(bal, "check_business_rules")}
                    balance_out = bal.output
            conf = call_tool("check_date_conflicts", {"employee_id": state["employee_id"], "start_date": str(start),
                                                      "end_date": str(end),
                                                      "exclude_application_id": state.get("application_id")},
                             state, config, "check_business_rules")
            if not conf.ok:
                return {"last_error": _err(conf, "check_business_rules")}
            conflicts_out = conf.output["conflicts"]
            c2, rule_errors, warnings = leave_rules.compose(fields, days.output, balance_out, policy_out, conflicts_out)
            computed.update(c2)
            for k, v in rule_errors.items():
                errors.setdefault(k, v)
            fields["number_of_days"] = computed.get("leave_days")
    else:
        val = call_tool("validate_form", {"employee_id": state["employee_id"], "form_id": tpl.id,
                                          "data": fields, "computed": {}}, state, config, "check_business_rules")
        if not val.ok:
            return {"last_error": _err(val, "check_business_rules")}
        for k, v in val.output["errors"].items():
            errors.setdefault(k, v)
    req, reasons = engine.evaluate_approval(tpl, fields, computed, employee)
    computed["approval_required"] = req
    computed["approval_reasons"] = reasons
    computed["approver_name"] = employee.get("manager_name") if tpl.approval.approver == "manager" else "Administrator"
    return {"fields": fields, "computed": computed, "validation_errors": errors, "warnings": warnings}


@instrumented("detect_missing")
def detect_missing(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    if not tpl:
        return {"missing_fields": []}
    return {"missing_fields": engine.missing_fields(tpl, state.get("fields") or {}, state.get("computed") or {})}


def _ack_changes(tpl: FormTemplate, state: AgentState) -> str | None:
    changes = [c for c in (state.get("changes") or []) if c != "number_of_days"]
    if not changes:
        return None
    fields = state.get("fields") or {}
    shown = []
    for c in changes[:4]:
        f = tpl.field(c)
        val = fields.get(c)
        if f and f.type in ("long_text", "text") and isinstance(val, str) and len(val) > 50:
            shown.append(f.label.lower() + " noted")
        elif f:
            shown.append(f"{f.label.lower()}: {_fmt(tpl, c, fields.get(c))}")
    if "resumed" in (state.get("notes") or []):
        return None
    return "Got it (" + "; ".join(shown) + ")."


def _autosave(state: AgentState, config, tpl: FormTemplate, status: str = "Draft") -> dict:
    if not user_fields(tpl, state.get("fields") or {}):
        return {}
    res = call_tool("save_draft", {
        "employee_id": state["employee_id"], "form_id": tpl.id, "data": state.get("fields") or {},
        "computed": state.get("computed") or {}, "application_id": state.get("application_id"),
        "conversation_id": state.get("conversation_id"), "workflow_id": state.get("workflow_id"),
        "status": status}, state, config, "autosave")
    return {"application_id": res.output["id"], "last_tool": "save_draft"} if res.ok else {}


@instrumented("ask_followup")
def ask_followup(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    parts = list(state.get("response_parts") or [])
    notes = state.get("notes") or []
    employee = state.get("employee") or {}
    if "other_employee" in notes:
        parts.append("Note: I can only prepare applications for you, so this form is filed under your own name "
                     f"({employee.get('name')}).")
    ack = _ack_changes(tpl, state)
    if ack:
        parts.append(ack)
    errors = state.get("validation_errors") or {}
    missing = state.get("missing_fields") or []
    pending = None
    suggestions: list[str] = []
    if errors:
        order = [f.id for f in tpl.fields] + ["number_of_days"]
        first = sorted(errors, key=lambda k: order.index(k) if k in order else 99)[0]
        parts.append(errors[first])
        if first == "number_of_days":
            parts.append("Would you like to shorten the dates, or switch to a leave type that doesn't use this "
                         "balance (for example Unpaid Leave)?")
            suggestions = ["Switch to Unpaid Leave", "Check my leave balance"]
        elif first in ("start_date", "end_date") and "overlap" in errors[first]:
            parts.append("Please choose different dates.")
            pending = "start_date"
        else:
            pending = first if tpl.field(first) and not tpl.field(first).readonly else None
            if pending and tpl.field(pending).type not in ("date",):
                parts.append(_question(tpl, pending))
            suggestions = _suggestions_for(tpl, pending, employee)
    elif missing:
        pending = missing[0]
        if pending == "end_date" and "start_date" in missing:
            pending = "start_date"
        intro = ""
        if not user_fields(tpl, state.get("fields") or {}) and state.get("intent") == "start_form":
            intro = f"Sure, I can help with your {tpl.name}. "
        parts.append(intro + _question(tpl, pending))
        suggestions = _suggestions_for(tpl, pending, employee)
    run = get_run(config)
    run.stats.clarifications += 1
    update = {"response_parts": parts, "pending_field": pending, "suggestions": suggestions, "stage": "collecting",
              "clarification_turns": (state.get("clarification_turns") or 0) + 1,
              "confirmation_status": "none"}
    update.update(_autosave({**state, **update}, config, tpl))
    set_workflow_status(state.get("workflow_id"), "active", stage="collecting",
                        application_id=update.get("application_id") or state.get("application_id"))
    return update


@instrumented("generate_preview")
def generate_preview(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    fields = state.get("fields") or {}
    computed = state.get("computed") or {}
    rows = engine.build_preview(tpl, fields, computed, state.get("validation_errors") or {})
    parts = list(state.get("response_parts") or [])
    ack = _ack_changes(tpl, state)
    if ack and state.get("stage") == "collecting" and "resumed" not in (state.get("notes") or []):
        parts.append(ack)
    summary = []
    if tpl.rules_module == "leave":
        days = computed.get("leave_days")
        summary.append(leave_rules.days(days).replace("day", "working day") if isinstance(days, (int, float)) else "")
        if computed.get("excluded_holidays"):
            summary.append("excludes " + ", ".join(h["name"] for h in computed["excluded_holidays"]))
        if computed.get("balance_available") is not None:
            summary.append(f"{leave_rules.days(computed['balance_after'])} left after this")
    if computed.get("approval_required"):
        summary.append(f"needs approval from {computed.get('approver_name') or 'your manager'}")
    parts.append("Here is your " + tpl.name + " for review" +
                 (f" ({'; '.join(s for s in summary if s)})" if any(summary) else "") +
                 ". You can edit any field in the preview. Shall I submit it?")
    card = {"type": "form_preview", "form_id": tpl.id, "form_name": tpl.name, "rows": rows,
            "approval_required": computed.get("approval_required", False),
            "approval_reasons": computed.get("approval_reasons", []), "approver_name": computed.get("approver_name"),
            "warnings": state.get("warnings") or [], "destination": tpl.submission.destination,
            "application_id": state.get("application_id")}
    update = {"response_parts": parts, "cards": [*(state.get("cards") or []), card], "stage": "awaiting_confirmation",
              "confirmation_status": "requested", "pending_field": None,
              "suggestions": ["Submit", "Save as draft", "Cancel"]}
    update.update(_autosave({**state, **update}, config, tpl, status="Awaiting Confirmation"))
    card["application_id"] = update.get("application_id") or state.get("application_id")
    set_workflow_status(state.get("workflow_id"), "paused", stage="awaiting_confirmation",
                        application_id=card["application_id"])
    log_event("preview_generated", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
              employee_id=state.get("employee_id"), node="generate_preview",
              payload={"form_id": tpl.id, "approval_required": card["approval_required"]})
    return update


@instrumented("human_confirmation")
def human_confirmation(state: AgentState, config):
    """Pauses the graph until the employee acts on the preview (human-in-the-loop interrupt)."""
    value = interrupt({"type": "confirmation", "form_id": state.get("form_id"),
                       "application_id": state.get("application_id")})
    log_event("human_input_received", conversation_id=state.get("conversation_id"),
              workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"), node="human_confirmation",
              payload={"kind": (value or {}).get("kind"), "action": (value or {}).get("action")})
    return Command(goto="receive_input", update={"user_input": value or {}})


@instrumented("confirmation_gate")
def confirmation_gate(state: AgentState, config) -> dict:
    stage = state.get("stage")
    parts = list(state.get("response_parts") or [])
    tpl = tpl_of(state)
    if not tpl or stage not in ("awaiting_confirmation", "failed_submission"):
        if tpl and stage == "collecting":
            missing = state.get("missing_fields") or []
            if missing or state.get("validation_errors"):
                labels = ", ".join(tpl.field(m).label.lower() for m in missing if tpl.field(m)) or "a few fixes"
                parts.append(f"I can't submit yet. I still need: {labels}.")
            else:
                parts.append("Please review the preview first, then confirm.")
            if state.get("pending_field"):
                parts.append(_question(tpl, state["pending_field"]))
        elif stage in ("submitted", "pending_approval"):
            parts.append(f"That application is already submitted (reference {state.get('reference')}).")
        else:
            parts.append("There's nothing waiting to be submitted. What would you like to do?")
        log_event("confirmation_rejected", conversation_id=state.get("conversation_id"),
                  workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"),
                  node="confirmation_gate", status="blocked", payload={"stage": stage})
        return {"response_parts": parts, "confirmation_status": state.get("confirmation_status") or "none"}
    key = state.get("idempotency_key") or f"{state.get('conversation_id')}:{state.get('application_id')}:" \
                                           f"{uuid.uuid4().hex[:12]}"
    log_event("confirmation_received", conversation_id=state.get("conversation_id"),
              workflow_id=state.get("workflow_id"), employee_id=state.get("employee_id"), node="confirmation_gate",
              payload={"idempotency_key": key})
    return {"confirmation_status": "confirmed", "stage": "confirmed", "idempotency_key": key}


@instrumented("submit")
def submit(state: AgentState, config) -> dict:
    tpl = tpl_of(state)
    tool = tpl.submission.tool
    args = {"employee_id": state["employee_id"], "form_id": tpl.id, "data": state.get("fields") or {},
            "application_id": state.get("application_id"), "idempotency_key": state["idempotency_key"],
            "conversation_id": state.get("conversation_id"), "workflow_id": state.get("workflow_id")}
    res = call_tool(tool, args, state, config, "submit", stage="confirmed", confirmed=True)
    if not res.ok:
        return {"last_error": _err(res, "submit"), "submission_status": "failed", "last_tool": tool,
                "last_tool_result": {"tool": tool, "error": res.error_code}}
    app = res.output
    pending = app["status"] == "Pending Approval"
    parts = list(state.get("response_parts") or [])
    if app.get("duplicate"):
        parts.append("This application was already received earlier, so I didn't submit it again.")
    msg = f"Submitted. Your reference number is **{app['reference']}**. It has been sent to {app['destination']}."
    if pending:
        msg += " It now needs approval before it is final."
    parts.append(msg)
    card = {"type": "submission_result", "reference": app["reference"], "status": app["status"],
            "form_name": app["form_name"], "application_id": app["id"], "destination": app["destination"],
            "approval_required": app["approval_required"], "approval_reasons": app["approval_reasons"]}
    log_event("submission", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
              employee_id=state.get("employee_id"), node="submit",
              payload={"reference": app["reference"], "status": app["status"], "duplicate": app.get("duplicate")})
    set_workflow_status(state.get("workflow_id"), "pending_approval" if pending else "completed",
                        stage="pending_approval" if pending else "submitted", application_id=app["id"])
    return {"reference": app["reference"], "application_id": app["id"], "submission_status": "succeeded",
            "stage": "pending_approval" if pending else "submitted", "pending_approval": pending,
            "response_parts": parts, "cards": [*(state.get("cards") or []), card], "last_tool": tool,
            "last_tool_result": {"tool": tool, "reference": app["reference"], "status": app["status"]},
            "suggestions": ["View my applications", "Check my leave balance"], "pending_field": None}


@instrumented("request_approval")
def request_approval(state: AgentState, config) -> dict:
    from app.agent.runtime import get_runtime

    parts = list(state.get("response_parts") or [])
    approval = get_runtime().start_approval(
        application_id=state["application_id"], employee_id=state["employee_id"],
        conversation_id=state.get("conversation_id"), form_workflow_id=state.get("workflow_id"),
        reasons=(state.get("computed") or {}).get("approval_reasons") or [])
    if approval.get("ok"):
        parts.append(f"I've sent it to {approval.get('approver_name')} for approval. I'll post an update here when "
                     "they decide.")
    else:
        parts.append("Your application is safely submitted, but the approval service didn't respond. The approval "
                     "request is queued and can be retried from the Workflow Monitor; you don't need to submit again.")
    return {"approval": approval, "response_parts": parts}


@instrumented("backend_info")
def backend_info(state: AgentState, config) -> dict:
    intent = state.get("intent")
    parts = list(state.get("response_parts") or [])
    cards = list(state.get("cards") or [])
    eid = state["employee_id"]
    if intent == "check_balance":
        res = call_tool("get_leave_balance", {"employee_id": eid}, state, config, "backend_info")
        if not res.ok:
            return {"last_error": _err(res, "backend_info")}
        bal = res.output["balances"]
        lines = [f"{v['label']}: {v['available']:g} of {v['entitlement']:g} days available" for v in bal.values()]
        parts.append("Here is your current leave balance: " + "; ".join(lines) + ".")
        cards.append({"type": "leave_balance", "balances": bal, "as_of": res.output["as_of"]})
    elif intent == "list_applications":
        res = call_tool("list_employee_applications", {"employee_id": eid}, state, config, "backend_info")
        if not res.ok:
            return {"last_error": _err(res, "backend_info")}
        apps = res.output["applications"]
        if not apps:
            parts.append("You don't have any applications yet.")
        else:
            parts.append(f"You have {len(apps)} application(s). Here are the most recent ones.")
        cards.append({"type": "applications", "applications": apps[:6]})
    elif intent == "check_status":
        ref = (state.get("intent_detail") or {}).get("reference")
        res = call_tool("get_application_status", {"employee_id": eid, "reference": ref}, state, config, "backend_info")
        if not res.ok:
            if res.error_code in ("permission_denied", "not_found"):
                parts.append(f"I couldn't find an application {ref} under your name.")
                return {"response_parts": parts}
            return {"last_error": _err(res, "backend_info")}
        a = res.output["application"]
        parts.append(f"{a['reference']} ({a['form_name']}) is **{a['status']}**"
                     + (f": {a['approval_stage']}." if a.get("approval_stage") else "."))
        cards.append({"type": "applications", "applications": [a]})
    tpl = tpl_of(state)
    if tpl and state.get("stage") == "collecting" and state.get("pending_field"):
        parts.append(f"Back to your {tpl.name}: {_question(tpl, state['pending_field'])}")
    elif tpl and state.get("stage") == "awaiting_confirmation":
        parts.append(f"Your {tpl.name} is still waiting for your confirmation in the preview.")
    return {"response_parts": parts, "cards": cards, "last_tool_result": {"intent": intent}}


@instrumented("handle_error")
def handle_error(state: AgentState, config) -> dict:
    err = state.get("last_error") or {}
    parts = list(state.get("response_parts") or [])
    code = err.get("code", "")
    node = err.get("node", "")
    tpl = tpl_of(state)
    update: dict = {}
    log_event("error_handled", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
              employee_id=state.get("employee_id"), node="handle_error", status="error",
              error=f"{code}: {err.get('message')}", payload={"failed_node": node, "tool": err.get("tool")})
    if node == "submit":
        if code in ("validation_error",):
            parts.append("The HR system rejected the form because some details are no longer valid. "
                         "Let's fix them before submitting.")
            update.update({"stage": "collecting", "confirmation_status": "none"})
        elif code in ("permission_denied",):
            parts.append("You don't have permission to submit this form, so nothing was sent. "
                         "Please contact your manager or the service desk.")
            update.update({"stage": "collecting", "confirmation_status": "none"})
            set_workflow_status(state.get("workflow_id"), "failed", error=err.get("message", ""))
        else:
            parts.append(f"I couldn't submit your application: {(err.get('user_message') or 'a system error occurred').rstrip('.')}. "
                         "Your form is saved, and retrying is safe: it won't create a duplicate. "
                         "Press Submit to try again.")
            update.update({"stage": "failed_submission", "confirmation_status": "requested"})
            set_workflow_status(state.get("workflow_id"), "failed", error=err.get("message", ""),
                                stage="failed_submission")
            if tpl:
                update.update(_autosave(state, config, tpl, status="Failed"))
        update["suggestions"] = ["Retry", "Save as draft", "Cancel"]
    else:
        parts.append(f"Sorry, I hit a problem while checking that: {(err.get('user_message') or 'system error').rstrip('.')}. "
                     "Nothing you've entered has been lost. Please try again in a moment.")
        update["suggestions"] = ["Try again"]
        if state.get("stage") == "awaiting_confirmation":
            update["stage"] = "collecting"
    update["response_parts"] = parts
    return update


HELP_TEXT = ("I can help you with:\n"
             "- **Leave**: apply for annual, sick, emergency, unpaid, parental or other leave, and check your balance\n"
             "- **IT access**: request access to a company system\n"
             "- **Business requests**: facilities, procurement, events, training, legal review\n"
             "- **Expense claims**: claim back business expenses\n"
             "- **Drafts and status**: continue a saved draft or check an application")


@instrumented("respond")
def respond(state: AgentState, config) -> dict:
    parts = list(state.get("response_parts") or [])
    intent = state.get("intent")
    employee = state.get("employee") or {}
    suggestions = state.get("suggestions") or []
    first = (employee.get("name") or "").split(" ")[0]
    if not parts:
        if intent == "greeting":
            parts.append(f"Hi {first}! " + HELP_TEXT)
        elif intent == "choose_form":
            parts.append("Which form do you need? " + HELP_TEXT)
        elif intent in ("help",):
            parts.append(HELP_TEXT)
        elif intent in ("provide_info", "edit_field") and not state.get("form_id"):
            parts.append("I'm not sure which form that belongs to. " + HELP_TEXT)
        else:
            parts.append("I didn't quite catch that. " + HELP_TEXT)
        suggestions = suggestions or ["Apply for annual leave", "Check my leave balance", "Request system access",
                                      "Submit an expense claim", "Continue my draft"]
    return {"response_parts": parts, "suggestions": suggestions}


# ------------------------------------------------------------------ routing
def route_after_context(state: AgentState) -> str:
    return "handle_error" if state.get("last_error") else "classify_intent"


def route_intent(state: AgentState) -> str:
    intent = state.get("intent")
    if intent == "confirm":
        return "confirmation_gate"
    if intent in ("check_balance", "check_status", "list_applications"):
        return "backend_info"
    if intent in ("start_form", "resume_draft", "cancel", "save_draft"):
        return "select_workflow"
    if intent in ("provide_info", "edit_field") and state.get("form_id") and state.get("stage") in ACTIVE_STAGES:
        return "load_template"
    return "respond"


def route_after_select(state: AgentState) -> str:
    if state.get("last_error"):
        return "handle_error"
    if state.get("intent") in ("start_form", "resume_draft") and state.get("form_id") and \
            state.get("stage") == "collecting":
        return "load_template"
    return "respond"


def route_after_template(state: AgentState) -> str:
    return "extract_slots" if state.get("template") and state.get("form_id") else "respond"


def route_after_rules(state: AgentState) -> str:
    return "handle_error" if state.get("last_error") else "detect_missing"


def route_after_missing(state: AgentState) -> str:
    if state.get("missing_fields") or state.get("validation_errors"):
        return "ask_followup"
    return "generate_preview"


def route_after_gate(state: AgentState) -> str:
    return "submit" if state.get("confirmation_status") == "confirmed" and state.get("stage") == "confirmed" \
        else "respond"


def route_after_submit(state: AgentState) -> str:
    if state.get("last_error"):
        return "handle_error"
    return "request_approval" if state.get("pending_approval") else "respond"


def route_after_info(state: AgentState) -> str:
    return "handle_error" if state.get("last_error") else "respond"


def route_after_respond(state: AgentState) -> str:
    if state.get("stage") in ("awaiting_confirmation", "failed_submission") and \
            state.get("confirmation_status") == "requested":
        return "human_confirmation"
    return "__end__"
