"""Applications, approvals, templates and tool registry endpoints."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, ValidationError

from app.agent.runtime import get_runtime
from app.api.deps import current_employee, require_admin, require_approver
from app.forms.registry import registry as templates
from app.harness.registry import tool_registry
from app.services.mock_backend import get_backend

router = APIRouter(prefix="/api")


def _own_app(application_id: str, emp: dict, allow_approver: bool = False) -> dict:
    app = get_backend().applications.get(application_id)
    if not app:
        raise HTTPException(404, "Application not found")
    if app["employee_id"] == emp["id"]:
        return app
    roles = set(emp["roles"])
    if "admin" in roles or (allow_approver and "approver" in roles and app.get("approver_id") == emp["id"]):
        return app
    raise HTTPException(403, "You can only view your own applications")


@router.get("/applications")
def list_applications(emp: dict = Depends(current_employee)):
    return get_backend().applications.list_for_employee(emp["id"])


@router.get("/applications/{application_id}")
def get_application(application_id: str, emp: dict = Depends(current_employee)):
    app = _own_app(application_id, emp, allow_approver=True)
    names = {p["id"]: p["name"] for p in get_backend().employees.list_profiles()}
    app["employee_name"] = names.get(app["employee_id"])
    app["approver_name"] = names.get(app.get("approver_id"))
    for e in app.get("events", []):
        e["actor_name"] = names.get(e["actor_id"], e["actor_id"])
    for a in app.get("approvals", []):
        a["approver_name"] = names.get(a["approver_id"])
    tpl = templates.get(app["form_id"])
    if tpl:
        from app.forms import engine
        app["rows"] = [r for r in engine.build_preview(tpl, app["data"], app.get("computed") or {}, {})]
    return app


@router.post("/applications/{application_id}/cancel")
def cancel_application(application_id: str, emp: dict = Depends(current_employee)):
    return get_backend().applications.cancel(emp["id"], application_id)


@router.post("/applications/{application_id}/resume")
def resume_application(application_id: str, emp: dict = Depends(current_employee)):
    """Open a new conversation and restore the draft into it."""
    app = _own_app(application_id, emp)
    if app["employee_id"] != emp["id"]:
        raise HTTPException(403, "Only the owner can continue a draft")
    if app["status"] not in ("Draft", "Awaiting Confirmation", "Failed"):
        raise HTTPException(409, f"Applications with status {app['status']} cannot be continued")
    rt = get_runtime()
    conv = rt.create_conversation(emp["id"], title=f"Continue: {app['form_name']}")
    result = rt.handle(conv["id"], emp["id"], {"kind": "action", "action": "resume_draft",
                                                "application_id": application_id})
    return {"conversation_id": conv["id"], **result}


class InfoIn(BaseModel):
    text: str = Field(min_length=1, max_length=2000)


@router.post("/applications/{application_id}/respond")
def respond_info(application_id: str, body: InfoIn, emp: dict = Depends(current_employee)):
    return get_runtime().provide_info(application_id, emp, body.text)


# ------------------------------------------------------------------ approvals
@router.get("/approvals")
def approvals(emp: dict = Depends(current_employee)):
    require_approver(emp)
    backend = get_backend()
    is_admin = "admin" in emp["roles"]
    names = {p["id"]: p["name"] for p in backend.employees.list_profiles()}

    def enrich(items):
        out = []
        for x in items:
            app = backend.applications.get(x["application_id"])
            if not app:
                continue
            out.append({**x, "approver_name": names.get(x["approver_id"]), "application": {
                k: app[k] for k in ("id", "reference", "form_name", "status", "approval_stage", "data", "computed",
                                    "employee_id", "submitted_at", "leave_days", "start_date", "end_date",
                                    "approval_reasons", "events")},
                "employee_name": names.get(app["employee_id"])})
        return out

    return {"pending": enrich(backend.approvals.pending_for(emp["id"], is_admin)),
            "history": enrich(backend.approvals.history_for(emp["id"], is_admin))}


class DecisionIn(BaseModel):
    decision: str = Field(pattern="^(approve|reject|request_info)$")
    comment: str = Field(default="", max_length=2000)


@router.post("/approvals/{application_id}/decision")
def decide(application_id: str, body: DecisionIn, emp: dict = Depends(current_employee)):
    return get_runtime().decide(application_id, emp, body.decision, body.comment)


# ------------------------------------------------------------------ templates & tools
@router.get("/templates")
def list_templates(emp: dict = Depends(current_employee)):
    out = []
    for t in templates.all().values():
        d = t.model_dump(mode="json", by_alias=True)
        d["accessible"] = not t.permission or t.permission in emp["permissions"] or "admin" in emp["roles"]
        out.append(d)
    return out


@router.get("/templates/{form_id}")
def get_template(form_id: str, emp: dict = Depends(current_employee)):
    t = templates.get(form_id)
    if not t:
        raise HTTPException(404, "Template not found")
    return t.model_dump(mode="json", by_alias=True)


@router.post("/templates")
def add_template(definition: dict, emp: dict = Depends(current_employee)):
    require_admin(emp)
    try:
        tpl = templates.add(definition)
    except ValidationError as exc:
        raise HTTPException(422, f"Invalid template: {exc.errors()[:3]}")
    return tpl.model_dump(mode="json", by_alias=True)


@router.get("/tools")
def list_tools(emp: dict = Depends(current_employee)):
    require_admin(emp)
    return [t.describe() for t in tool_registry.all()]
