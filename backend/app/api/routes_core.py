"""System, employee, dashboard, conversation, attachment and leave endpoints."""
from __future__ import annotations

import shutil
from collections import Counter
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.agent.llm import llm_enabled
from app.agent.runtime import get_runtime
from app.api.deps import current_employee
from app.config import settings
from app.core import clock, settings_store
from app.db.database import session_scope
from app.db.models import Application, Attachment, Conversation, Message
from app.forms.registry import registry as templates
from app.services.mock_backend import get_backend

router = APIRouter(prefix="/api")

PUBLIC_PROFILE_KEYS = ("id", "name", "department", "job_title", "manager_id", "email", "roles", "form_categories",
                       "requires_additional_approval", "profile_note", "permissions")


@router.get("/health")
def health():
    return {"status": "ok"}


@router.get("/meta")
def meta():
    agent = settings_store.get("agent") or {}
    return {"app": "Enterprise Forms & Workflow Assistant", "environment": settings.app_env,
            "demo_notice": "Development/demo environment. Mock authentication, not production security.",
            "llm_mode": "llm" if llm_enabled() else "deterministic", "model": agent.get("model_name"),
            "api_key_configured": bool(settings.openai_api_key), "today": clock.today().isoformat(),
            "dev": settings_store.get("dev") or {}}


@router.get("/employees")
def list_employees():
    """Test accounts for the identity switcher (mock auth)."""
    out = []
    for p in get_backend().employees.list_profiles():
        out.append({k: p[k] for k in ("id", "name", "job_title", "department", "roles", "profile_note")})
    return out


@router.get("/me")
def me(emp: dict = Depends(current_employee)):
    backend = get_backend()
    manager = backend.employees.get_profile(emp["manager_id"])["name"] if emp.get("manager_id") else None
    balance = backend.leave.get_balance(emp["id"]) if "forms.leave" in emp["permissions"] else None
    return {**{k: emp.get(k) for k in PUBLIC_PROFILE_KEYS}, "phone": emp.get("phone"), "manager_name": manager,
            "leave_balance": balance}


@router.get("/leave/balance")
def leave_balance(emp: dict = Depends(current_employee)):
    if "forms.leave" not in emp["permissions"]:
        raise HTTPException(403, "No leave permission")
    return get_backend().leave.get_balance(emp["id"])


@router.get("/dashboard")
def dashboard(emp: dict = Depends(current_employee)):
    backend = get_backend()
    apps = backend.applications.list_for_employee(emp["id"])
    counts = Counter(a["status"] for a in apps)
    with session_scope() as s:
        all_forms = Counter(f for (f,) in s.query(Application.form_name).filter(Application.status != "Draft").all())
    usable = [t for t in templates.all().values() if not t.permission or t.permission in emp["permissions"]]
    frequent = sorted(usable, key=lambda t: -all_forms.get(t.name, 0))
    activity = []
    for a in apps[:8]:
        activity.append({"application_id": a["id"], "reference": a["reference"], "form_name": a["form_name"],
                         "status": a["status"], "updated_at": a["updated_at"], "stage": a["approval_stage"]})
    pending_for_me = []
    if {"approver", "admin"} & set(emp["roles"]):
        pending_for_me = backend.approvals.pending_for(emp["id"], "admin" in emp["roles"])
    drafts = [a for a in apps if a["status"] in ("Draft", "Awaiting Confirmation", "Failed")]
    return {
        "stats": {"total": len([a for a in apps if a["status"] != "Cancelled"]),
                  "drafts": len(drafts), "pending": counts.get("Pending Approval", 0) + counts.get("Submitted", 0),
                  "pending_approval": counts.get("Pending Approval", 0), "approved": counts.get("Approved", 0),
                  "rejected": counts.get("Rejected", 0), "submitted": counts.get("Submitted", 0)},
        "recent_activity": activity,
        "frequent_forms": [{"id": t.id, "name": t.name, "category": t.category, "description": t.description,
                            "uses": all_forms.get(t.name, 0)} for t in frequent],
        "latest_draft": drafts[0] if drafts else None,
        "approvals_waiting": len(pending_for_me),
    }


# ------------------------------------------------------------------ conversations
class MessageIn(BaseModel):
    text: str = Field(default="", max_length=4000)
    attachment_id: str | None = None
    client_id: str | None = Field(default=None, max_length=80)


class ActionIn(BaseModel):
    action: str
    field: str | None = None
    value: object | None = None
    form_id: str | None = None
    application_id: str | None = None
    attachment_id: str | None = None
    client_id: str | None = Field(default=None, max_length=80)


def _attachment(emp: dict, att_id: str | None) -> dict | None:
    if not att_id:
        return None
    with session_scope() as s:
        a = s.get(Attachment, att_id)
        if not a or a.employee_id != emp["id"]:
            raise HTTPException(404, "Attachment not found")
        return {"id": a.id, "name": a.filename}


@router.get("/conversations")
def list_conversations(emp: dict = Depends(current_employee)):
    with session_scope() as s:
        rows = (s.query(Conversation).filter(Conversation.employee_id == emp["id"], Conversation.archived.is_(False))
                .order_by(Conversation.updated_at.desc()).limit(50).all())
        return [{"id": c.id, "title": c.title, "updated_at": c.updated_at.isoformat(),
                 "created_at": c.created_at.isoformat()} for c in rows]


@router.post("/conversations")
def create_conversation(emp: dict = Depends(current_employee)):
    return get_runtime().create_conversation(emp["id"])


@router.get("/conversations/{conversation_id}")
def get_conversation(conversation_id: str, emp: dict = Depends(current_employee)):
    rt = get_runtime()
    state = rt.conversation_state(conversation_id, emp["id"])
    with session_scope() as s:
        c = s.get(Conversation, conversation_id)
        msgs = (s.query(Message).filter(Message.conversation_id == conversation_id).order_by(Message.id).all())
        return {"id": c.id, "title": c.title, "state": state,
                "messages": [{"id": m.id, "role": m.role, "content": m.content, "meta": m.meta or {},
                              "created_at": m.created_at.isoformat()} for m in msgs]}


@router.post("/conversations/{conversation_id}/clear")
def clear_conversation(conversation_id: str, emp: dict = Depends(current_employee)):
    get_runtime().clear_conversation(conversation_id, emp["id"])
    return {"ok": True}


@router.delete("/conversations/{conversation_id}")
def archive_conversation(conversation_id: str, emp: dict = Depends(current_employee)):
    get_runtime()._check_owner(conversation_id, emp["id"])
    with session_scope() as s:
        s.get(Conversation, conversation_id).archived = True
    return {"ok": True}


@router.post("/conversations/{conversation_id}/messages")
def post_message(conversation_id: str, body: MessageIn, emp: dict = Depends(current_employee)):
    att = _attachment(emp, body.attachment_id)
    if not body.text.strip() and not att:
        raise HTTPException(422, "Message is empty")
    ui = {"kind": "message", "text": body.text.strip()}
    if att:
        ui["attachment"] = att
    return get_runtime().handle(conversation_id, emp["id"], ui, client_id=body.client_id)


@router.post("/conversations/{conversation_id}/actions")
def post_action(conversation_id: str, body: ActionIn, emp: dict = Depends(current_employee)):
    allowed = {"confirm", "cancel", "save_draft", "edit", "attach", "start_form", "resume_draft", "check_balance",
               "list_applications"}
    if body.action not in allowed:
        raise HTTPException(422, f"Unknown action '{body.action}'")
    ui = {"kind": "action", "action": body.action}
    for k in ("field", "value", "form_id", "application_id"):
        v = getattr(body, k)
        if v is not None:
            ui[k] = v
    if body.attachment_id:
        att = _attachment(emp, body.attachment_id)
        ui["attachment"] = att
        if body.action == "edit":
            ui["value"] = att
    return get_runtime().handle(conversation_id, emp["id"], ui, client_id=body.client_id)


# ------------------------------------------------------------------ attachments
MAX_UPLOAD = 10 * 1024 * 1024
ALLOWED_EXT = {".pdf", ".png", ".jpg", ".jpeg", ".doc", ".docx", ".xlsx", ".txt", ".csv"}


@router.post("/attachments")
def upload(file: UploadFile = File(...), emp: dict = Depends(current_employee)):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in ALLOWED_EXT:
        raise HTTPException(422, f"File type {ext or '(none)'} is not allowed")
    up = Path(settings.upload_dir)
    up.mkdir(parents=True, exist_ok=True)
    with session_scope() as s:
        a = Attachment(employee_id=emp["id"], filename=Path(file.filename).name, content_type=file.content_type or "",
                       path="")
        s.add(a)
        s.flush()
        dest = up / f"{a.id}{ext}"
        with dest.open("wb") as fh:
            shutil.copyfileobj(file.file, fh, length=1024 * 1024)
        size = dest.stat().st_size
        if size > MAX_UPLOAD:
            dest.unlink(missing_ok=True)
            raise HTTPException(413, "File is larger than 10 MB")
        a.path = str(dest)
        a.size = size
        return {"id": a.id, "name": a.filename, "size": size}


@router.get("/attachments/{attachment_id}")
def download(attachment_id: str, emp: dict = Depends(current_employee)):
    with session_scope() as s:
        a = s.get(Attachment, attachment_id)
        if not a:
            raise HTTPException(404, "Not found")
        if a.employee_id != emp["id"] and not ({"admin", "approver"} & set(emp["roles"])):
            raise HTTPException(403, "Not your attachment")
        return FileResponse(a.path, filename=a.filename)
