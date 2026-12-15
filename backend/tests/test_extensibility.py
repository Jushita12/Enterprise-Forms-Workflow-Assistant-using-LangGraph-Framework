"""Extensibility tests 28-30 plus unit tests for the date parser and form engine."""
from __future__ import annotations

from datetime import date

from conftest import H

from app.core import settings_store
from app.core.dates import find_dates
from app.forms import engine
from app.forms.registry import registry

TRAINING_TEMPLATE = {
    "id": "training_request",
    "name": "Training Request",
    "description": "Request approval to attend an external course.",
    "category": "HR",
    "permission": "forms.business",
    "keywords": ["training", "course", "certification", "workshop"],
    "submission": {"destination": "Learning & Development", "tool": "submit_business_form", "reference_prefix": "TR"},
    "approval": {"approver": "manager", "rules": [
        {"when": {"field": "course_fee", "gt": 1000}, "reason": "Courses above 1,000 need approval"}]},
    "fields": [
        {"id": "course_name", "label": "Course name", "type": "text", "required": True,
         "question": "Which course do you want to attend?"},
        {"id": "provider", "label": "Provider", "type": "dropdown", "required": True,
         "options": ["Coursera", "AWS Training", "Udemy", "Other"], "question": "Who runs the course?"},
        {"id": "course_fee", "label": "Course fee (MYR)", "type": "number", "required": True,
         "question": "What does it cost?", "validation": {"min": 0}},
        {"id": "start_date", "label": "Course start", "type": "date", "required": True,
         "question": "When does it start?", "validation": {"not_past": True}},
    ],
}


def test_28_add_new_form_template_through_configuration(chat, client):
    r = client.post("/api/templates", headers=H("A9001"), json=TRAINING_TEMPLATE)
    assert r.status_code == 200
    assert client.post("/api/templates", headers=H("E1001"), json=TRAINING_TEMPLATE).status_code == 403
    assert "training_request" in registry.all()
    c = chat("E1001")
    c.say("I'd like to request a training course")
    assert c.state["form_id"] == "training_request"
    c.say("AWS Solutions Architect Associate")
    c.say("AWS Training")
    c.say("RM 1,800")
    c.say("18 January")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.state["approval_required"]
    c.act("confirm")
    assert c.state["reference"].startswith("TR-2026-")


def test_29_change_business_rule_through_configuration(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    assert c.state["approval_required"] is False
    policy = settings_store.get("leave_policy")
    policy["manager_approval_threshold_days"] = 1
    settings_store.put("leave_policy", policy)
    hol = settings_store.get("holidays")
    hol["holidays"].append({"date": "2026-12-15", "name": "Company Day"})
    settings_store.put("holidays", hol)
    c2 = chat("E1001")
    c2.say("annual leave 14 Dec to 16 Dec, reason: errands, contact 0123456789")
    assert c2.state["leave_days"] == 2  # 15 Dec is now a holiday
    assert c2.state["approval_required"] is True


def test_30_existing_workflows_still_work_after_changes(chat, client):
    client.post("/api/templates", headers=H("A9001"), json=TRAINING_TEMPLATE)
    c = chat("E1001")
    c.say("I want to apply for annual leave next Monday and Tuesday because I'm moving house. Contact 0123456789")
    c.act("confirm")
    assert c.state["reference"].startswith("LV-")
    c2 = chat("E1001")
    c2.say("I need read only access to Confluence")
    assert c2.state["form_id"] == "it_access_request"
    assert c2.field("access_level") == "Read-only"


# ---------------------------------------------------------------- unit tests
def test_date_parser_variants():
    t = date(2026, 12, 11)
    d = lambda s: [m.value.isoformat() for m in find_dates(s, t)]  # noqa: E731
    assert d("next Monday and Tuesday") == ["2026-12-14", "2026-12-15"]
    assert d("15-17 December") == ["2026-12-15", "2026-12-17"]
    assert d("Dec 15 to Dec 17") == ["2026-12-15", "2026-12-17"]
    assert d("2027-01-04") == ["2027-01-04"]
    assert d("5 Jan") == ["2027-01-05"]  # rolls into next year
    assert d("21/12 to 23/12") == ["2026-12-21", "2026-12-23"]
    assert d("tomorrow") == ["2026-12-12"]
    assert d("I may go") == []


def test_engine_coercion_and_conditions():
    tpl = registry.get("it_access_request")
    f = tpl.field("access_level")
    assert engine.coerce_value(f, "admin please", date(2026, 12, 11)) == ("Administrator", None)
    assert engine.coerce_value(tpl.field("required_date"), "next Monday", date(2026, 12, 11))[0] == "2026-12-14"
    assert engine.is_required(tpl.field("expiry_date"), {"access_duration": "Temporary"}, {})
    assert not engine.is_required(tpl.field("expiry_date"), {"access_duration": "Permanent"}, {})
    err = engine.validate_field(tpl.field("expiry_date"), "2026-12-01", {"required_date": "2026-12-14"},
                                date(2026, 12, 11))
    assert err and "after" in err
    num = registry.get("expense_claim").field("amount")
    assert engine.coerce_value(num, "RM 1,250.50", date(2026, 12, 11))[0] == 1250.5
