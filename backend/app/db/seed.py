"""Mock company data: employees, sample applications and default settings."""
from __future__ import annotations

from datetime import date, datetime, timedelta

from app.core import clock, settings_store
from app.db.database import create_all, drop_all, session_scope
from app.db.models import Application, ApplicationEvent, Approval, Employee

ALL_FORMS = ["forms.leave", "forms.it_access", "forms.business", "forms.expense"]

EMPLOYEES = [
    dict(id="E1001", name="Aisha Rahman", department="Engineering", job_title="Senior Software Engineer",
         manager_id="M2001", email="aisha.rahman@northwind.example", phone="+60 12-345 6789",
         roles=["employee"], permissions=ALL_FORMS, form_categories=["HR", "IT", "Business", "Finance"],
         leave_entitlements={"annual": 14, "sick": 14, "emergency": 3, "parental": 98},
         leave_used={"annual": 3, "sick": 1}, requires_additional_approval=False,
         profile_note="Employee A: normal employee with sufficient leave balance"),
    dict(id="E1002", name="Ben Carter", department="Marketing", job_title="Marketing Executive",
         manager_id="M2002", email="ben.carter@northwind.example", phone="+60 13-222 4410",
         roles=["employee"], permissions=ALL_FORMS, form_categories=["HR", "IT", "Business", "Finance"],
         leave_entitlements={"annual": 14, "sick": 14, "emergency": 3, "parental": 7},
         leave_used={"annual": 13, "sick": 12, "emergency": 3}, requires_additional_approval=False,
         profile_note="Employee B: insufficient leave balance (1 annual day left)"),
    dict(id="E1003", name="Chen Wei Ling", department="Finance", job_title="Finance Analyst (Probation)",
         manager_id="M2002", email="weiling.chen@northwind.example", phone="+60 16-778 9021",
         roles=["employee"], permissions=ALL_FORMS, form_categories=["HR", "IT", "Business", "Finance"],
         leave_entitlements={"annual": 8, "sick": 14, "emergency": 3, "parental": 98},
         leave_used={"annual": 0}, requires_additional_approval=True,
         profile_note="Employee C: on probation, every request needs additional approval"),
    dict(id="E1004", name="Dev Patel", department="Operations", job_title="Contract Data Specialist",
         manager_id="M2001", email="dev.patel@northwind-contractors.example", phone="+60 17-501 3300",
         roles=["employee"], permissions=["forms.leave", "forms.expense"], form_categories=["HR", "Finance"],
         leave_entitlements={"annual": 7, "sick": 10, "emergency": 2}, leave_used={"annual": 1},
         requires_additional_approval=False,
         profile_note="Employee D: contractor, restricted from IT access and business request forms"),
    dict(id="M2001", name="Daniel Lee", department="Engineering", job_title="Engineering Manager",
         manager_id="A9001", email="daniel.lee@northwind.example", phone="+60 12-900 1122",
         roles=["employee", "approver"], permissions=ALL_FORMS, form_categories=["HR", "IT", "Business", "Finance"],
         leave_entitlements={"annual": 18, "sick": 14, "emergency": 3, "parental": 7}, leave_used={"annual": 5},
         requires_additional_approval=False, profile_note="Test approver: manager of Aisha and Dev"),
    dict(id="M2002", name="Sarah Tan", department="Marketing & Finance Operations", job_title="Head of Operations",
         manager_id="A9001", email="sarah.tan@northwind.example", phone="+60 12-555 8080",
         roles=["employee", "approver"], permissions=ALL_FORMS, form_categories=["HR", "IT", "Business", "Finance"],
         leave_entitlements={"annual": 20, "sick": 14, "emergency": 3, "parental": 98}, leave_used={"annual": 2},
         requires_additional_approval=False, profile_note="Test approver: manager of Ben and Wei Ling"),
    dict(id="A9001", name="Priya Nair", department="People & Technology", job_title="HR & IT Systems Administrator",
         manager_id=None, email="priya.nair@northwind.example", phone="+60 12-100 2000",
         roles=["employee", "approver", "admin"], permissions=ALL_FORMS,
         form_categories=["HR", "IT", "Business", "Finance"],
         leave_entitlements={"annual": 20, "sick": 14, "emergency": 3, "parental": 98}, leave_used={"annual": 4},
         requires_additional_approval=False, profile_note="Administrator: settings, logs, monitor, any approval"),
]


def _ts(days_ago: int, hour: int = 10) -> datetime:
    d = clock.today() - timedelta(days=days_ago)
    return datetime(d.year, d.month, d.day, hour, 15)


def _sample_applications(s) -> None:
    t = clock.today()

    def leave(ref, emp, lt, start, end, days, status, reason, ago, approver=None, rejection=""):
        app = Application(
            reference=ref, employee_id=emp, form_id="leave_application", form_name="Leave Application",
            category="HR", status=status, data={"leave_type": lt, "start_date": start.isoformat(),
                                                "end_date": end.isoformat(), "reason": reason,
                                                "contact_during_leave": "Mobile"},
            computed={"leave_days": days}, destination="HRIS Leave Module", start_date=start.isoformat(),
            end_date=end.isoformat(), leave_days=days, leave_type=lt, submitted_at=_ts(ago),
            created_at=_ts(ago), updated_at=_ts(max(ago - 1, 0)), approver_id=approver,
            approval_required=approver is not None, rejection_reason=rejection,
            approval_stage={"Approved": "Approved by manager", "Rejected": "Rejected by manager",
                            "Pending Approval": "Waiting for manager"}.get(status, ""),
            idempotency_key=f"seed-{ref}")
        s.add(app)
        s.flush()
        s.add(ApplicationEvent(application_id=app.id, event="submitted", actor_id=emp, detail="Submitted via assistant",
                               created_at=_ts(ago)))
        if approver:
            s.add(Approval(application_id=app.id, approver_id=approver,
                           status={"Approved": "approved", "Rejected": "rejected"}.get(status, "pending"),
                           reasons=["Leave longer than 3 working days"], comment=rejection,
                           requested_at=_ts(ago), decided_at=_ts(ago - 1) if status in ("Approved", "Rejected") else None,
                           idempotency_key=f"seed-apr-{ref}"))
            if status in ("Approved", "Rejected"):
                s.add(ApplicationEvent(application_id=app.id, event=status.lower(), actor_id=approver,
                                       detail=rejection or "Approved", created_at=_ts(max(ago - 1, 0))))

    y = t.year
    leave(f"LV-{y}-00001", "E1001", "annual", t - timedelta(days=40), t - timedelta(days=38), 3, "Approved",
          "Family trip", 55, approver="M2001")
    leave(f"LV-{y}-00002", "E1001", "sick", t - timedelta(days=20), t - timedelta(days=20), 1, "Submitted",
          "Fever", 20)
    leave(f"LV-{y}-00003", "E1002", "annual", t - timedelta(days=90), t - timedelta(days=86), 5, "Rejected",
          "Holiday", 100, approver="M2002", rejection="Campaign launch week, please pick other dates")

    biz = Application(
        reference=f"IT-{y}-00001", employee_id="E1001", form_id="it_access_request", form_name="IT Access Request",
        category="IT", status="Approved", data={"system": "Jira", "access_level": "Standard User",
                                                "business_justification": "Sprint planning for the payments team",
                                                "required_date": (t - timedelta(days=30)).isoformat(),
                                                "access_duration": "Permanent"},
        destination="IT Service Desk (ServiceNow queue: ACCESS)", submitted_at=_ts(30), created_at=_ts(30),
        updated_at=_ts(29), approval_stage="Provisioned", idempotency_key="seed-IT-1")
    s.add(biz)
    exp = Application(
        reference=f"EX-{y}-00001", employee_id="E1003", form_id="expense_claim", form_name="Business Expense Claim",
        category="Finance", status="Pending Approval", data={"expense_category": "Travel", "amount": 640,
                                                             "currency": "MYR", "description": "Client visit to Penang"},
        destination="Finance Accounts Payable", submitted_at=_ts(2), created_at=_ts(2), updated_at=_ts(2),
        approval_required=True, approver_id="M2002", approval_stage="Waiting for manager",
        approval_reasons=["Claims above 500 require manager approval"], idempotency_key="seed-EX-1")
    s.add(exp)
    s.flush()
    s.add(Approval(application_id=exp.id, approver_id="M2002", status="pending",
                   reasons=["Claims above 500 require manager approval"], requested_at=_ts(2),
                   idempotency_key="seed-apr-EX-1"))
    s.add(ApplicationEvent(application_id=exp.id, event="approval_requested", actor_id="system",
                           detail="Sent to Sarah Tan", created_at=_ts(2)))


def seed(with_samples: bool = True) -> None:
    with session_scope() as s:
        for e in EMPLOYEES:
            if not s.get(Employee, e["id"]):
                s.add(Employee(**e))
    from app.db.models import Setting

    with session_scope() as s:
        has_settings = s.query(Setting).count() > 0
    if not has_settings:
        settings_store.reset()
    else:
        settings_store.clear_cache()
    if with_samples:
        with session_scope() as s:
            if s.query(Application).count() == 0:
                _sample_applications(s)


def reset_database(with_samples: bool = True) -> None:
    drop_all()
    create_all()
    seed(with_samples=with_samples)


def ensure_initialised() -> None:
    create_all()
    with session_scope() as s:
        empty = s.query(Employee).count() == 0
    if empty:
        seed(with_samples=True)


if __name__ == "__main__":  # python -m app.db.seed
    reset_database()
    print("Database reset with sample data.")
