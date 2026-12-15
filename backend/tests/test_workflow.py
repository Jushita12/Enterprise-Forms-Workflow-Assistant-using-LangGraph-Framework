"""Workflow tests 13-17: routing, tools, approval pause/resume/reject."""
from __future__ import annotations

from app.agent import nlu
from app.db.database import session_scope
from app.db.models import Application, ExecutionLog, Message, ToolInvocation, Workflow
from app.forms.registry import registry
from app.services.mock_backend import get_backend


def test_13_intent_routing():
    tpls = list(registry.all().values())
    idle = {"stage": "idle"}
    cases = {
        "I want to apply for annual leave next Monday and Tuesday.": ("start_form", "leave_application"),
        "I need to submit a business expense claim.": ("start_form", "expense_claim"),
        "I want to request access to a company system.": ("start_form", "it_access_request"),
        "I'd like to raise a general business request": ("start_form", "general_business_request"),
        "Can you check my remaining leave balance?": ("check_balance", None),
        "I started a leave application yesterday. Can I continue it?": ("resume_draft", "leave_application"),
        "What's the status of LV-2026-00001?": ("check_status", None),
        "show my applications": ("list_applications", None),
        "hello": ("greeting", None),
    }
    for text, (intent, form) in cases.items():
        got, detail = nlu.classify({"kind": "message", "text": text}, idle, tpls)
        assert got == intent, text
        if form:
            assert detail.get("form_id") == form, text
    # inside an active form, an answer is information, not a new form
    active = {"stage": "collecting", "form_id": "general_business_request", "pending_field": "description"}
    got, _ = nlu.classify({"kind": "message", "text": "Access to a meeting room for the offsite"}, active, tpls)
    assert got == "provide_info"


def test_14_multiple_backend_tools(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    wf = c.state["workflow_id"]
    with session_scope() as s:
        tools = {t for (t,) in s.query(ExecutionLog.tool_name).filter(
            ExecutionLog.workflow_id == wf, ExecutionLog.event_type == "tool_success").all()}
    assert {"get_employee_profile", "get_form_template", "calculate_leave_days", "check_leave_policy",
            "get_leave_balance", "check_date_conflicts", "save_draft"} <= tools
    with session_scope() as s:
        m = s.get(Workflow, wf).metrics
    assert m["tool_calls"] >= 7 and m["node_executions"] >= 10


def _submit_needing_approval(chat):
    c = chat("E1003")  # Wei Ling: every request needs additional approval
    c.say("annual leave 14 Dec, reason: bank appointment, contact 0167789021")
    assert c.state["approval_required"]
    c.act("confirm")
    return c


def test_15_pause_for_approval(chat, env):
    c = _submit_needing_approval(chat)
    assert c.state["stage"] == "pending_approval"
    app = get_backend().applications.get(c.state["application_id"])
    assert app["status"] == "Pending Approval" and app["approver_id"] == "M2002"
    snap = env.approval_graph.get_state({"configurable": {"thread_id": f"approval:{app['id']}"}})
    assert snap.interrupts, "approval graph should be paused at the approver interrupt"
    with session_scope() as s:
        wfs = s.query(Workflow).filter(Workflow.application_id == app["id"]).all()
        assert {w.status for w in wfs} == {"pending_approval"}


def test_16_resume_after_approval(chat, env):
    c = _submit_needing_approval(chat)
    app_id = c.state["application_id"]
    approver = get_backend().employees.get_profile("M2002")
    out = env.decide(app_id, approver, "approve", "Approved, enjoy")
    assert out["status"] == "Approved"
    with session_scope() as s:
        assert s.query(Application).filter(Application.reference == c.state["reference"]).count() == 1
        assert s.query(ToolInvocation).filter(ToolInvocation.tool_name == "submit_leave_application").count() == 1
        statuses = {w.kind: w.status for w in s.query(Workflow).filter(Workflow.application_id == app_id).all()}
        assert statuses == {"form": "completed", "approval": "completed"}
        note = s.query(Message).filter(Message.conversation_id == c.conversation_id).order_by(Message.id.desc()).first()
        assert "approved" in note.content
    # the conversation carries on normally afterwards
    c.say("what's my leave balance?")
    assert "Annual Leave" in c.text


def test_17_reject_approval_updates_workflow(chat, env):
    c = _submit_needing_approval(chat)
    app_id = c.state["application_id"]
    bal_before = get_backend().leave.get_balance("E1003")["balances"]["annual"]["available"]
    approver = get_backend().employees.get_profile("M2002")
    env.decide(app_id, approver, "reject", "Quarter-end close that week")
    app = get_backend().applications.get(app_id)
    assert app["status"] == "Rejected"
    assert app["rejection_reason"] == "Quarter-end close that week"
    assert [e["event"] for e in app["events"]][-1] == "rejected"
    bal_after = get_backend().leave.get_balance("E1003")["balances"]["annual"]["available"]
    assert bal_after == bal_before + 1  # rejected leave no longer reserves balance
    with session_scope() as s:
        assert s.query(Workflow).filter(Workflow.application_id == app_id, Workflow.kind == "form").one().status \
            == "completed"


def test_request_more_information_loop(chat, env):
    c = _submit_needing_approval(chat)
    app_id = c.state["application_id"]
    approver = get_backend().employees.get_profile("M2002")
    employee = get_backend().employees.get_profile("E1003")
    env.decide(app_id, approver, "request_info", "Who covers your reconciliations?")
    assert "More information" in get_backend().applications.get(app_id)["approval_stage"]
    env.provide_info(app_id, employee, "Sarah's team covers them")
    env.decide(app_id, approver, "approve", "")
    assert get_backend().applications.get(app_id)["status"] == "Approved"
