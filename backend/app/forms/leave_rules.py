"""Leave business rules. Combines the outputs of the leave tools into computed values and
blocking errors. Used by the agent's business-rule node and again, server side, by the
submission tool so the backend never trusts the agent's view."""
from __future__ import annotations

from datetime import date


def days(n: float) -> str:
    return f"{n:g} day" if n == 1 else f"{n:g} days"


def compose(fields: dict, days_out: dict | None, balance_out: dict | None, policy_out: dict | None,
            conflicts_out: list | None) -> tuple[dict, dict[str, str], list[str]]:
    """Returns (computed, errors_by_field, warnings)."""
    computed: dict = {}
    errors: dict[str, str] = {}
    warnings: list[str] = []
    lt = fields.get("leave_type")
    if days_out is not None:
        computed["leave_days"] = days_out.get("working_days", 0)
        computed["calendar_days"] = days_out.get("calendar_days", 0)
        computed["excluded_weekend_days"] = len(days_out.get("weekend_days", []))
        computed["excluded_holidays"] = days_out.get("holidays", [])
    if policy_out is not None:
        for e in policy_out.get("errors", []):
            errors.setdefault(e["field"], e["message"])
        warnings.extend(policy_out.get("warnings", []))
        computed["document_required"] = policy_out.get("document_required", False)
        computed["emergency_contact_required"] = policy_out.get("emergency_contact_required", False)
        computed["approval_reasons"] = policy_out.get("approval_reasons", [])
        computed["leave_type_label"] = policy_out.get("label")
    if balance_out is not None and lt:
        bal = balance_out.get("balances", {}).get(lt)
        if bal is not None:
            computed["balance_available"] = bal["available"]
            needed = computed.get("leave_days", 0)
            computed["balance_after"] = bal["available"] - needed
            if needed > bal["available"]:
                errors.setdefault(
                    "number_of_days",
                    f"You only have {days(bal['available'])} of {bal['label']} available, "
                    f"but this request needs {days(needed)}.")
    if conflicts_out:
        c = conflicts_out[0]
        errors.setdefault(
            "start_date",
            f"These dates overlap with {c.get('reference') or 'another application'} "
            f"({c['start_date']} to {c['end_date']}, {c['status']}).")
        computed["conflicts"] = conflicts_out
    return computed, errors, warnings


def parse_dates(fields: dict) -> tuple[date | None, date | None]:
    try:
        s = date.fromisoformat(fields["start_date"]) if fields.get("start_date") else None
        e = date.fromisoformat(fields["end_date"]) if fields.get("end_date") else None
        return s, e
    except ValueError:
        return None, None


def evaluate_with_backend(backend, employee_id: str, fields: dict, exclude_application_id: str | None):
    """Server-side re-evaluation used by the submission tool."""
    start, end = parse_dates(fields)
    if not (start and end and fields.get("leave_type")):
        return {}, {"start_date": "Leave type and dates are required."}, []
    days = backend.leave.calculate_days(start, end)
    policy = backend.leave.check_policy(employee_id, fields["leave_type"], start, end, days["working_days"])
    balance = backend.leave.get_balance(employee_id) if policy.get("requires_balance") else None
    conflicts = backend.leave.check_conflicts(employee_id, start, end, exclude_application_id)
    return compose(fields, days, balance, policy, conflicts)
