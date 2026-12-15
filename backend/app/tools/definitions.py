"""Tool definitions: typed input/output schemas + implementation over the backend facade.

Each tool is registered in the central registry with its governance policy. The agent
never calls the backend directly; it goes through app.harness.executor.execute_tool.
"""
from __future__ import annotations

from datetime import date
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.core import clock
from app.forms import engine, leave_rules
from app.forms.registry import registry as templates
from app.harness.context import ExecutionContext
from app.harness.registry import ToolSpec, tool_registry
from app.services.errors import NotFound, PermissionDenied, ValidationFailure
from app.services.mock_backend import get_backend

backend = get_backend


# ------------------------------------------------------------------ schemas
class EmployeeRef(BaseModel):
    employee_id: str = Field(min_length=2, max_length=20)


class ProfileOut(BaseModel):
    id: str
    name: str
    department: str
    job_title: str
    manager_id: str | None
    email: str
    phone: str
    roles: list[str]
    permissions: list[str]
    form_categories: list[str]
    requires_additional_approval: bool
    manager_name: str | None = None


class BalanceItem(BaseModel):
    label: str
    entitlement: float
    used: float
    pending_or_booked: float
    available: float


class BalanceOut(BaseModel):
    employee_id: str
    balances: dict[str, BalanceItem]
    as_of: str


class PolicyIn(BaseModel):
    employee_id: str
    leave_type: str
    start_date: date
    end_date: date
    leave_days: float = Field(ge=0)


class PolicyError(BaseModel):
    field: str
    message: str


class PolicyOut(BaseModel):
    errors: list[PolicyError]
    warnings: list[str]
    approval_required: bool
    approval_reasons: list[str]
    document_required: bool
    emergency_contact_required: bool
    requires_balance: bool = False
    label: str | None = None


class DaysIn(BaseModel):
    start_date: date
    end_date: date


class Holiday(BaseModel):
    date: str
    name: str


class DaysOut(BaseModel):
    working_days: float
    calendar_days: int
    weekend_days: list[str]
    holidays: list[Holiday]


class ConflictIn(BaseModel):
    employee_id: str
    start_date: date
    end_date: date
    exclude_application_id: str | None = None


class Conflict(BaseModel):
    application_id: str
    reference: str | None
    start_date: str
    end_date: str
    status: str
    leave_type: str | None


class ConflictOut(BaseModel):
    conflicts: list[Conflict]


class TemplateIn(BaseModel):
    form_id: str


class TemplateOut(BaseModel):
    template: dict


class ValidateIn(BaseModel):
    employee_id: str
    form_id: str
    data: dict
    computed: dict = Field(default_factory=dict)


class ValidateOut(BaseModel):
    valid: bool
    errors: dict[str, str]
    missing_fields: list[str]
    approval_required: bool
    approval_reasons: list[str]


class DraftIn(BaseModel):
    employee_id: str
    form_id: str
    data: dict
    computed: dict = Field(default_factory=dict)
    application_id: str | None = None
    conversation_id: str | None = None
    workflow_id: str | None = None
    status: Literal["Draft", "Awaiting Confirmation", "Failed"] = "Draft"


class ApplicationOut(BaseModel):
    id: str
    reference: str | None
    employee_id: str
    form_id: str
    form_name: str
    status: str
    approval_stage: str = ""
    approval_required: bool = False
    approval_reasons: list[str] = Field(default_factory=list)
    approver_id: str | None = None
    data: dict = Field(default_factory=dict)
    computed: dict = Field(default_factory=dict)
    destination: str = ""
    submitted_at: str | None = None
    updated_at: str | None = None
    duplicate: bool = False
    conversation_id: str | None = None
    workflow_id: str | None = None


class GetDraftIn(BaseModel):
    employee_id: str
    application_id: str | None = None
    form_id: str | None = None


class GetDraftOut(BaseModel):
    draft: ApplicationOut | None


class SubmitIn(BaseModel):
    employee_id: str
    form_id: str
    data: dict
    application_id: str | None = None
    idempotency_key: str = Field(min_length=8)
    conversation_id: str | None = None
    workflow_id: str | None = None


class ApprovalIn(BaseModel):
    employee_id: str
    application_id: str
    reasons: list[str]
    idempotency_key: str = Field(min_length=8)
    workflow_id: str | None = None


class ApprovalOut(BaseModel):
    id: str
    application_id: str
    approver_id: str
    approver_name: str | None = None
    status: str
    reasons: list[str]
    duplicate: bool = False


class StatusIn(BaseModel):
    employee_id: str
    application_id: str | None = None
    reference: str | None = None


class StatusOut(BaseModel):
    application: ApplicationOut


class ListOut(BaseModel):
    applications: list[ApplicationOut]


# ------------------------------------------------------------------ implementations
def _get_employee_profile(inp: EmployeeRef, ctx: ExecutionContext) -> dict:
    p = backend().employees.get_profile(inp.employee_id)
    manager = None
    if p.get("manager_id"):
        try:
            manager = backend().employees.get_profile(p["manager_id"])["name"]
        except NotFound:
            manager = None
    return {**p, "manager_name": manager}


def _get_leave_balance(inp: EmployeeRef, ctx) -> dict:
    return backend().leave.get_balance(inp.employee_id)


def _check_leave_policy(inp: PolicyIn, ctx) -> dict:
    return backend().leave.check_policy(inp.employee_id, inp.leave_type, inp.start_date, inp.end_date, inp.leave_days)


def _calculate_leave_days(inp: DaysIn, ctx) -> dict:
    if inp.end_date < inp.start_date:
        raise ValidationFailure("The start date cannot be after the end date.")
    return backend().leave.calculate_days(inp.start_date, inp.end_date)


def _check_date_conflicts(inp: ConflictIn, ctx) -> dict:
    return {"conflicts": backend().leave.check_conflicts(inp.employee_id, inp.start_date, inp.end_date,
                                                         inp.exclude_application_id)}


def _template_or_raise(form_id: str, ctx: ExecutionContext):
    tpl = templates.get(form_id)
    if not tpl:
        raise NotFound(f"Form template '{form_id}' does not exist")
    if not ctx.has_permission(tpl.permission):
        raise PermissionDenied(f"Your profile does not have access to the {tpl.name} form.")
    return tpl


def _get_form_template(inp: TemplateIn, ctx) -> dict:
    return {"template": _template_or_raise(inp.form_id, ctx).model_dump(mode="json", by_alias=True)}


def _server_side_validation(form_id: str, employee_id: str, data: dict, computed: dict,
                            application_id: str | None, ctx: ExecutionContext):
    """Re-runs every rule on the server. Returns (template, clean_data, computed, errors, missing, approval)."""
    tpl = _template_or_raise(form_id, ctx)
    profile = backend().employees.get_profile(employee_id)
    clean = engine.prefill(tpl, profile, data)  # identity fields always come from the profile
    computed = dict(computed or {})
    errors = engine.validate_all(tpl, clean, computed, clock.today())
    if tpl.rules_module == "leave":
        leave_computed, leave_errors, _ = leave_rules.evaluate_with_backend(backend(), employee_id, clean,
                                                                           application_id)
        computed.update(leave_computed)
        for k, v in leave_errors.items():
            errors.setdefault(k, v)
        clean["number_of_days"] = computed.get("leave_days")
    missing = engine.missing_fields(tpl, clean, computed)
    required, reasons = engine.evaluate_approval(tpl, clean, computed, profile)
    computed["approval_required"] = required
    return tpl, clean, computed, errors, missing, (required, reasons), profile


def _validate_form(inp: ValidateIn, ctx) -> dict:
    _, _, _, errors, missing, (req, reasons), _ = _server_side_validation(
        inp.form_id, inp.employee_id, inp.data, inp.computed, None, ctx)
    return {"valid": not errors and not missing, "errors": errors, "missing_fields": missing,
            "approval_required": req, "approval_reasons": reasons}


def _save_draft(inp: DraftIn, ctx) -> dict:
    tpl = _template_or_raise(inp.form_id, ctx)
    return backend().applications.save_draft(
        employee_id=inp.employee_id, form_id=tpl.id, form_name=tpl.name, category=tpl.category, data=inp.data,
        computed=inp.computed, application_id=inp.application_id, conversation_id=inp.conversation_id,
        workflow_id=inp.workflow_id, status=inp.status)


def _get_draft(inp: GetDraftIn, ctx) -> dict:
    return {"draft": backend().applications.get_draft(inp.employee_id, inp.application_id, inp.form_id)}


def _submit(inp: SubmitIn, ctx: ExecutionContext) -> dict:
    tpl, clean, computed, errors, missing, (req, reasons), profile = _server_side_validation(
        inp.form_id, inp.employee_id, inp.data, {}, inp.application_id, ctx)
    # A retried call after a successful-but-timed-out submission must return the original record,
    # so the idempotency lookup happens inside the service before validation errors are raised.
    existing = backend().applications.get_draft(inp.employee_id, inp.application_id) if inp.application_id else None
    if existing and existing.get("reference"):
        return {**existing, "duplicate": True}
    if errors or missing:
        raise ValidationFailure("Form is not complete or valid", detail={"errors": errors, "missing": missing})
    approver = backend().employees.resolve_approver(inp.employee_id, tpl.approval.approver) if req else None
    return backend().applications.submit(
        employee_id=inp.employee_id, form_id=tpl.id, form_name=tpl.name, category=tpl.category, data=clean,
        computed=computed, idempotency_key=inp.idempotency_key, application_id=inp.application_id,
        approval_required=req, approval_reasons=reasons, approver_id=approver["id"] if approver else None,
        destination=tpl.submission.destination, reference_prefix=tpl.submission.reference_prefix,
        conversation_id=inp.conversation_id, workflow_id=inp.workflow_id)


def _submit_precondition_leave(inp: SubmitIn, ctx) -> None:
    if inp.form_id != "leave_application":
        raise ValidationFailure("submit_leave_application only accepts leave applications")


def _submit_precondition_business(inp: SubmitIn, ctx) -> None:
    if inp.form_id == "leave_application":
        raise ValidationFailure("Use submit_leave_application for leave")


def _request_manager_approval(inp: ApprovalIn, ctx) -> dict:
    app = backend().applications.get(inp.application_id)
    if not app:
        raise NotFound("Application not found")
    if app["employee_id"] != inp.employee_id:
        raise PermissionDenied("Approval can only be requested for your own application")
    tpl = templates.get(app["form_id"])
    approver_id = app.get("approver_id") or backend().employees.resolve_approver(
        inp.employee_id, tpl.approval.approver if tpl else "manager")["id"]
    out = backend().approvals.request(inp.application_id, approver_id, inp.reasons, inp.idempotency_key,
                                      inp.workflow_id)
    out["approver_name"] = backend().employees.get_profile(approver_id)["name"]
    return out


def _get_application_status(inp: StatusIn, ctx) -> dict:
    apps = backend().applications
    app = apps.get(inp.application_id) if inp.application_id else (
        apps.find_by_reference(inp.reference) if inp.reference else None)
    if not app:
        raise NotFound("Application not found")
    if app["employee_id"] != inp.employee_id:
        raise PermissionDenied("You can only view your own applications")
    return {"application": app}


def _list_employee_applications(inp: EmployeeRef, ctx) -> dict:
    return {"applications": backend().applications.list_for_employee(inp.employee_id)}


# ------------------------------------------------------------------ registration
def register_all() -> None:
    R = tool_registry.register
    R(ToolSpec("get_employee_profile", "Fetch the authenticated employee's profile", EmployeeRef, ProfileOut,
               _get_employee_profile, cross_employee_roles={"admin", "approver"}))
    R(ToolSpec("get_leave_balance", "Leave balances per leave type", EmployeeRef, BalanceOut, _get_leave_balance,
               permission="forms.leave"))
    R(ToolSpec("check_leave_policy", "Apply configurable leave policy rules", PolicyIn, PolicyOut,
               _check_leave_policy, permission="forms.leave"))
    R(ToolSpec("calculate_leave_days", "Working days between two dates (weekends/holidays excluded)", DaysIn,
               DaysOut, _calculate_leave_days, owner_field=None))
    R(ToolSpec("check_date_conflicts", "Detect overlapping leave applications", ConflictIn, ConflictOut,
               _check_date_conflicts, permission="forms.leave"))
    R(ToolSpec("get_form_template", "Load a form template the employee may use", TemplateIn, TemplateOut,
               _get_form_template, owner_field=None))
    R(ToolSpec("validate_form", "Server-side validation of a form", ValidateIn, ValidateOut, _validate_form))
    R(ToolSpec("save_draft", "Create or update a draft application", DraftIn, ApplicationOut, _save_draft,
               side_effect=True))
    R(ToolSpec("get_draft", "Load a saved draft", GetDraftIn, GetDraftOut, _get_draft))
    R(ToolSpec("submit_leave_application", "Submit a confirmed leave application to HRIS", SubmitIn, ApplicationOut,
               _submit, permission="forms.leave", requires_confirmation=True, side_effect=True,
               allowed_stages={"confirmed"}, idempotency_field="idempotency_key",
               precondition=_submit_precondition_leave))
    R(ToolSpec("submit_business_form", "Submit a confirmed business form", SubmitIn, ApplicationOut, _submit,
               requires_confirmation=True, side_effect=True, allowed_stages={"confirmed"},
               idempotency_field="idempotency_key", precondition=_submit_precondition_business))
    R(ToolSpec("request_manager_approval", "Ask the approver to review an application", ApprovalIn, ApprovalOut,
               _request_manager_approval, side_effect=True, idempotency_field="idempotency_key"))
    R(ToolSpec("get_application_status", "Status of one of the employee's applications", StatusIn, StatusOut,
               _get_application_status))
    R(ToolSpec("list_employee_applications", "All applications of the employee", EmployeeRef, ListOut,
               _list_employee_applications))


register_all()
