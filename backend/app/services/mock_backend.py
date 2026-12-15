"""Mock implementation of the company backend over the local database."""
from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy import func

from app.core import clock, settings_store
from app.db.database import session_scope
from app.db.models import Application, ApplicationEvent, Approval, Employee, utcnow
from app.services.calendar import calculate_working_days
from app.services.errors import NotFound, PermissionDenied, ValidationFailure

ACTIVE_STATUSES = {"Submitted", "Pending Approval", "Approved"}
CANCELLABLE = {"Draft", "Awaiting Confirmation", "Failed"}


def employee_to_dict(e: Employee) -> dict:
    return {
        "id": e.id, "name": e.name, "department": e.department, "job_title": e.job_title,
        "manager_id": e.manager_id, "email": e.email, "phone": e.phone, "roles": list(e.roles or []),
        "permissions": list(e.permissions or []), "form_categories": list(e.form_categories or []),
        "leave_entitlements": dict(e.leave_entitlements or {}), "leave_used": dict(e.leave_used or {}),
        "requires_additional_approval": e.requires_additional_approval, "profile_note": e.profile_note,
    }


def app_to_dict(a: Application, events: list | None = None, approvals: list | None = None) -> dict:
    d = {
        "id": a.id, "reference": a.reference, "employee_id": a.employee_id, "form_id": a.form_id,
        "form_name": a.form_name, "category": a.category, "status": a.status, "approval_stage": a.approval_stage,
        "approval_required": a.approval_required, "approval_reasons": a.approval_reasons or [],
        "approver_id": a.approver_id, "data": a.data or {}, "computed": a.computed or {},
        "conversation_id": a.conversation_id, "workflow_id": a.workflow_id, "destination": a.destination,
        "start_date": a.start_date, "end_date": a.end_date, "leave_days": a.leave_days, "leave_type": a.leave_type,
        "submitted_at": a.submitted_at.isoformat() if a.submitted_at else None,
        "created_at": a.created_at.isoformat() if a.created_at else None,
        "updated_at": a.updated_at.isoformat() if a.updated_at else None,
        "rejection_reason": a.rejection_reason,
    }
    if events is not None:
        d["events"] = [{"event": e.event, "actor_id": e.actor_id, "detail": e.detail,
                        "created_at": e.created_at.isoformat()} for e in events]
    if approvals is not None:
        d["approvals"] = [approval_to_dict(x) for x in approvals]
    return d


def approval_to_dict(x: Approval) -> dict:
    return {"id": x.id, "application_id": x.application_id, "approver_id": x.approver_id, "status": x.status,
            "reasons": x.reasons or [], "comment": x.comment,
            "requested_at": x.requested_at.isoformat() if x.requested_at else None,
            "decided_at": x.decided_at.isoformat() if x.decided_at else None, "workflow_id": x.workflow_id}


class MockEmployeeDirectory:
    def get_profile(self, employee_id: str) -> dict:
        with session_scope() as s:
            e = s.get(Employee, employee_id)
            if not e:
                raise NotFound(f"Employee {employee_id} not found")
            return employee_to_dict(e)

    def list_profiles(self) -> list[dict]:
        with session_scope() as s:
            return [employee_to_dict(e) for e in s.query(Employee).order_by(Employee.id).all()]

    def resolve_approver(self, employee_id: str, approver_kind: str = "manager") -> dict:
        with session_scope() as s:
            e = s.get(Employee, employee_id)
            if not e:
                raise NotFound(f"Employee {employee_id} not found")
            if approver_kind == "manager" and e.manager_id:
                m = s.get(Employee, e.manager_id)
                if m:
                    return employee_to_dict(m)
            admin = next((x for x in s.query(Employee).all() if "admin" in (x.roles or [])), None)
            if not admin:
                raise NotFound("No approver available")
            return employee_to_dict(admin)


class MockLeaveService:
    def get_balance(self, employee_id: str) -> dict:
        policy = settings_store.get("leave_policy")
        with session_scope() as s:
            e = s.get(Employee, employee_id)
            if not e:
                raise NotFound(f"Employee {employee_id} not found")
            reserved_rows = (
                s.query(Application.leave_type, func.sum(Application.leave_days))
                .filter(Application.employee_id == employee_id, Application.form_id == "leave_application",
                        Application.status.in_(["Submitted", "Pending Approval", "Approved"]),
                        Application.idempotency_key.notlike("seed-%"))
                .group_by(Application.leave_type).all()
            )
            reserved = {k: float(v or 0) for k, v in reserved_rows if k}
            out = {}
            for key, cfg in policy["leave_types"].items():
                if not cfg.get("requires_balance"):
                    continue
                bkey = cfg.get("balance_key", key)
                ent = float((e.leave_entitlements or {}).get(bkey, 0))
                used = float((e.leave_used or {}).get(bkey, 0))
                res = reserved.get(key, 0.0)
                out[key] = {"label": cfg["label"], "entitlement": ent, "used": used, "pending_or_booked": res,
                            "available": max(ent - used - res, 0.0)}
            return {"employee_id": employee_id, "balances": out, "as_of": clock.today().isoformat()}

    def calculate_days(self, start: date, end: date) -> dict:
        return calculate_working_days(start, end)

    def check_policy(self, employee_id: str, leave_type: str, start: date, end: date, days: float) -> dict:
        policy = settings_store.get("leave_policy")
        today = clock.today()
        errors, warnings, approval_reasons = [], [], []
        cfg = policy["leave_types"].get(leave_type)
        if not cfg:
            return {"errors": [{"field": "leave_type", "message": f"Unknown leave type '{leave_type}'."}],
                    "warnings": [], "approval_required": False, "approval_reasons": [],
                    "document_required": False, "emergency_contact_required": False}
        if end < start:
            errors.append({"field": "end_date", "message": "The start date cannot be after the end date."})
        allowed_past = cfg.get("allow_past_days")
        if allowed_past is None:
            allowed_past = policy.get("max_past_days", 0) if policy.get("allow_past_dates") else 0
        if start < today - timedelta(days=int(allowed_past)):
            if allowed_past:
                errors.append({"field": "start_date", "message":
                               f"{cfg['label']} can be backdated by at most {allowed_past} days."})
            else:
                errors.append({"field": "start_date", "message":
                               f"{cfg['label']} cannot start in the past. Please pick today or a later date."})
        if start > today + timedelta(days=int(policy.get("max_future_days", 365))):
            errors.append({"field": "start_date", "message": "Leave can only be booked up to a year ahead."})
        notice = int(cfg.get("min_notice_days", 0) or 0)
        if notice and start < today + timedelta(days=notice) and start >= today:
            errors.append({"field": "start_date", "message": f"{cfg['label']} needs {notice} days' notice."})
        if days <= 0 and end >= start:
            errors.append({"field": "start_date", "message":
                           "Those dates only cover weekends or public holidays, so no leave is needed."})
        document_required = bool(cfg.get("requires_document")) or (
            cfg.get("requires_document_over_days") is not None and days > cfg["requires_document_over_days"])
        emergency_required = bool(cfg.get("requires_emergency_contact")) or (
            days > policy.get("emergency_contact_required_over_days", 999))
        if cfg.get("always_requires_approval"):
            approval_reasons.append(f"{cfg['label']} always requires manager approval")
        threshold = policy.get("manager_approval_threshold_days")
        if threshold is not None and days > threshold:
            approval_reasons.append(f"Leave longer than {threshold} working days requires manager approval")
        if start < today and not errors:
            warnings.append("This leave is backdated.")
        return {"errors": errors, "warnings": warnings, "approval_required": bool(approval_reasons),
                "approval_reasons": approval_reasons, "document_required": document_required,
                "emergency_contact_required": emergency_required, "requires_balance": bool(cfg.get("requires_balance")),
                "label": cfg["label"]}

    def check_conflicts(self, employee_id: str, start: date, end: date, exclude_application_id: str | None) -> list[dict]:
        with session_scope() as s:
            q = s.query(Application).filter(
                Application.employee_id == employee_id, Application.form_id == "leave_application",
                Application.status.in_(list(ACTIVE_STATUSES)),
                Application.start_date <= end.isoformat(), Application.end_date >= start.isoformat())
            if exclude_application_id:
                q = q.filter(Application.id != exclude_application_id)
            return [{"application_id": a.id, "reference": a.reference, "start_date": a.start_date,
                     "end_date": a.end_date, "status": a.status, "leave_type": a.leave_type} for a in q.all()]


class MockApplicationService:
    def _event(self, s, app_id: str, event: str, actor: str, detail: str = "") -> None:
        s.add(ApplicationEvent(application_id=app_id, event=event, actor_id=actor, detail=detail))

    def save_draft(self, *, employee_id: str, form_id: str, form_name: str, category: str, data: dict,
                   computed: dict, application_id: str | None, conversation_id: str | None,
                   workflow_id: str | None, status: str = "Draft") -> dict:
        with session_scope() as s:
            app = s.get(Application, application_id) if application_id else None
            if app and app.employee_id != employee_id:
                raise PermissionDenied("You cannot modify another employee's application.")
            if app and app.status not in CANCELLABLE:
                return app_to_dict(app)  # already submitted: never overwrite
            if not app:
                app = Application(employee_id=employee_id, form_id=form_id, form_name=form_name, category=category)
                s.add(app)
                s.flush()
                self._event(s, app.id, "draft_created", employee_id, "Draft started in the assistant")
            app.data = data
            app.computed = computed
            app.status = status
            app.conversation_id = conversation_id
            app.workflow_id = workflow_id
            app.updated_at = utcnow()
            if form_id == "leave_application":
                app.start_date = data.get("start_date")
                app.end_date = data.get("end_date")
                app.leave_type = data.get("leave_type")
                app.leave_days = computed.get("leave_days")
            s.flush()
            return app_to_dict(app)

    def get_draft(self, employee_id: str, application_id: str | None = None, form_id: str | None = None) -> dict | None:
        with session_scope() as s:
            if application_id:
                app = s.get(Application, application_id)
                if not app:
                    return None
                if app.employee_id != employee_id:
                    raise PermissionDenied("You cannot open another employee's application.")
                return app_to_dict(app)
            q = s.query(Application).filter(Application.employee_id == employee_id,
                                             Application.status.in_(["Draft", "Awaiting Confirmation", "Failed"]))
            if form_id:
                q = q.filter(Application.form_id == form_id)
            app = q.order_by(Application.updated_at.desc()).first()
            return app_to_dict(app) if app else None

    def _next_reference(self, s, prefix: str) -> str:
        year = clock.today().year
        like = f"{prefix}-{year}-%"
        count = s.query(func.count(Application.id)).filter(Application.reference.like(like)).scalar() or 0
        n = count + 1
        while s.query(Application).filter(Application.reference == f"{prefix}-{year}-{n:05d}").first():
            n += 1
        return f"{prefix}-{year}-{n:05d}"

    def submit(self, *, employee_id: str, form_id: str, form_name: str, category: str, data: dict, computed: dict,
               idempotency_key: str, application_id: str | None, approval_required: bool,
               approval_reasons: list[str], approver_id: str | None, destination: str, reference_prefix: str,
               conversation_id: str | None, workflow_id: str | None) -> dict:
        if not idempotency_key:
            raise ValidationFailure("An idempotency key is required for submissions.")
        with session_scope() as s:
            existing = s.query(Application).filter(Application.idempotency_key == idempotency_key).first()
            if existing:
                d = app_to_dict(existing)
                d["duplicate"] = True
                return d
            app = s.get(Application, application_id) if application_id else None
            if app and app.employee_id != employee_id:
                raise PermissionDenied("You cannot submit another employee's application.")
            if app and app.status not in CANCELLABLE:
                d = app_to_dict(app)
                d["duplicate"] = True
                return d
            if not app:
                app = Application(employee_id=employee_id, form_id=form_id, form_name=form_name, category=category)
                s.add(app)
                s.flush()
            app.data = data
            app.computed = computed
            app.idempotency_key = idempotency_key
            app.reference = self._next_reference(s, reference_prefix)
            app.status = "Pending Approval" if approval_required else "Submitted"
            app.approval_required = approval_required
            app.approval_reasons = approval_reasons
            app.approver_id = approver_id
            app.approval_stage = "Waiting for approver" if approval_required else "Received by " + destination
            app.destination = destination
            app.submitted_at = utcnow()
            app.updated_at = utcnow()
            app.conversation_id = conversation_id
            app.workflow_id = workflow_id
            if form_id == "leave_application":
                app.start_date = data.get("start_date")
                app.end_date = data.get("end_date")
                app.leave_type = data.get("leave_type")
                app.leave_days = computed.get("leave_days")
            self._event(s, app.id, "submitted", employee_id, f"Submitted to {destination} as {app.reference}")
            s.flush()
            d = app_to_dict(app)
            d["duplicate"] = False
            return d

    def get(self, application_id: str) -> dict | None:
        with session_scope() as s:
            app = s.get(Application, application_id)
            if not app:
                return None
            events = s.query(ApplicationEvent).filter(ApplicationEvent.application_id == application_id) \
                .order_by(ApplicationEvent.id).all()
            approvals = s.query(Approval).filter(Approval.application_id == application_id) \
                .order_by(Approval.requested_at).all()
            return app_to_dict(app, events, approvals)

    def find_by_reference(self, reference: str) -> dict | None:
        with session_scope() as s:
            app = s.query(Application).filter(Application.reference == reference).first()
            return app_to_dict(app) if app else None

    def list_for_employee(self, employee_id: str) -> list[dict]:
        with session_scope() as s:
            rows = s.query(Application).filter(Application.employee_id == employee_id) \
                .order_by(Application.updated_at.desc()).all()
            return [app_to_dict(a) for a in rows]

    def cancel(self, employee_id: str, application_id: str) -> dict:
        with session_scope() as s:
            app = s.get(Application, application_id)
            if not app:
                raise NotFound("Application not found")
            if app.employee_id != employee_id:
                raise PermissionDenied("You cannot cancel another employee's application.")
            if app.status not in CANCELLABLE:
                raise ValidationFailure(f"Applications with status '{app.status}' cannot be cancelled.")
            app.status = "Cancelled"
            app.updated_at = utcnow()
            self._event(s, app.id, "cancelled", employee_id, "Cancelled by employee")
            return app_to_dict(app)

    def set_status(self, application_id: str, status: str, stage: str = "", actor: str = "system",
                   detail: str = "", rejection_reason: str | None = None) -> dict:
        with session_scope() as s:
            app = s.get(Application, application_id)
            if not app:
                raise NotFound("Application not found")
            app.status = status
            if stage:
                app.approval_stage = stage
            if rejection_reason is not None:
                app.rejection_reason = rejection_reason
            app.updated_at = utcnow()
            self._event(s, app.id, status.lower().replace(" ", "_"), actor, detail)
            return app_to_dict(app)

    def add_event(self, application_id: str, event: str, actor: str, detail: str) -> None:
        with session_scope() as s:
            self._event(s, application_id, event, actor, detail)


class MockApprovalService:
    def request(self, application_id: str, approver_id: str, reasons: list[str], idempotency_key: str,
                workflow_id: str | None) -> dict:
        with session_scope() as s:
            existing = s.query(Approval).filter(Approval.idempotency_key == idempotency_key).first()
            if existing:
                return {**approval_to_dict(existing), "duplicate": True}
            x = Approval(application_id=application_id, approver_id=approver_id, reasons=reasons,
                         idempotency_key=idempotency_key, workflow_id=workflow_id)
            s.add(x)
            approver = s.get(Employee, approver_id)
            s.add(ApplicationEvent(application_id=application_id, event="approval_requested", actor_id="system",
                                   detail=f"Approval requested from {approver.name if approver else approver_id}: "
                                          + "; ".join(reasons)))
            s.flush()
            return {**approval_to_dict(x), "duplicate": False}

    def latest(self, application_id: str) -> dict | None:
        with session_scope() as s:
            x = s.query(Approval).filter(Approval.application_id == application_id) \
                .order_by(Approval.requested_at.desc()).first()
            return approval_to_dict(x) if x else None

    def decide(self, application_id: str, approver_id: str, decision: str, comment: str) -> dict:
        with session_scope() as s:
            x = s.query(Approval).filter(Approval.application_id == application_id,
                                         Approval.status.in_(["pending", "info_requested"])) \
                .order_by(Approval.requested_at.desc()).first()
            if not x:
                raise ValidationFailure("There is no open approval for this application.")
            x.status = decision
            x.comment = comment
            x.decided_at = utcnow()
            return approval_to_dict(x)

    def reopen(self, application_id: str) -> None:
        with session_scope() as s:
            x = s.query(Approval).filter(Approval.application_id == application_id) \
                .order_by(Approval.requested_at.desc()).first()
            if x and x.status == "info_requested":
                x.status = "pending"

    def pending_for(self, approver_id: str, is_admin: bool) -> list[dict]:
        with session_scope() as s:
            q = s.query(Approval).filter(Approval.status.in_(["pending", "info_requested"]))
            if not is_admin:
                q = q.filter(Approval.approver_id == approver_id)
            return [approval_to_dict(x) for x in q.order_by(Approval.requested_at.desc()).all()]

    def history_for(self, approver_id: str, is_admin: bool, limit: int = 30) -> list[dict]:
        with session_scope() as s:
            q = s.query(Approval).filter(Approval.status.in_(["approved", "rejected"]))
            if not is_admin:
                q = q.filter(Approval.approver_id == approver_id)
            return [approval_to_dict(x) for x in q.order_by(Approval.decided_at.desc()).limit(limit).all()]


class MockBackend:
    """Facade grouping all services. Replace with a class exposing the same attributes
    to point the assistant at real systems."""

    def __init__(self):
        self.employees = MockEmployeeDirectory()
        self.leave = MockLeaveService()
        self.applications = MockApplicationService()
        self.approvals = MockApprovalService()


_backend = MockBackend()


def get_backend() -> MockBackend:
    return _backend
