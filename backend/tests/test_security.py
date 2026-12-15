"""Security tests 18-21: data access, confirmation, tool permissions, application isolation."""
from __future__ import annotations

from conftest import H

from app.db.database import session_scope
from app.db.models import Application
from app.harness.context import ExecutionContext
from app.harness.executor import execute_tool
from app.services.mock_backend import get_backend


def _ctx(emp_id: str, **kw) -> ExecutionContext:
    return ExecutionContext(employee=get_backend().employees.get_profile(emp_id), **kw)


def test_18_prevent_unauthorized_employee_data_access(env, chat, client):
    res = execute_tool("get_employee_profile", {"employee_id": "E1002"}, _ctx("E1001"))
    assert not res.ok and res.error_code == "permission_denied"
    res = execute_tool("get_leave_balance", {"employee_id": "E1003"}, _ctx("E1001"))
    assert not res.ok and res.error_code == "permission_denied"
    # Through the chat: a reference owned by someone else is not revealed
    c = chat("E1002")
    c.say("what's the status of LV-2026-00001?")  # belongs to E1001
    assert "couldn't find" in c.text
    # Conversations are private too
    other = env.create_conversation("E1001")
    r = client.get(f"/api/conversations/{other['id']}", headers=H("E1002"))
    assert r.status_code == 403


def test_19_prevent_submission_without_confirmation(env, chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec, reason: errands, contact 0123456789")
    args = {"employee_id": "E1001", "form_id": "leave_application", "data": {}, "idempotency_key": "test-key-123"}
    res = execute_tool("submit_leave_application", args, _ctx("E1001", stage="confirmed", confirmed=False))
    assert res.error_code == "confirmation_required"
    res = execute_tool("submit_leave_application", args, _ctx("E1001", stage="collecting", confirmed=True))
    assert res.error_code == "invalid_workflow_state"
    # typing "submit" before the form is complete does nothing
    c2 = chat("E1001")
    c2.say("I want to apply for leave")
    c2.say("submit")
    assert "can't submit yet" in c2.text
    with session_scope() as s:
        assert s.query(Application).filter(Application.employee_id == "E1001",
                                           Application.reference.isnot(None),
                                           Application.idempotency_key.notlike("seed-%")).count() == 0


def test_20_prevent_unauthorized_tool_execution(env, chat, client):
    c = chat("E1004")  # contractor without IT access permission
    c.say("I want to request access to a company system")
    assert "doesn't have access" in c.text
    assert c.state["form_id"] is None
    res = execute_tool("submit_business_form", {"employee_id": "E1004", "form_id": "it_access_request", "data": {},
                                                 "idempotency_key": "test-key-456"},
                       _ctx("E1004", stage="confirmed", confirmed=True))
    assert res.error_code == "permission_denied"
    res = execute_tool("delete_everything", {}, _ctx("E1001"))
    assert res.error_code == "not_found"
    assert client.get("/api/settings", headers=H("E1001")).status_code == 403
    assert client.get("/api/logs", headers=H("M2001")).status_code == 403
    assert client.put("/api/settings/agent", headers=H("E1001"), json={}).status_code == 403
    # an approver cannot decide on applications assigned to someone else
    pend = client.get("/api/approvals", headers=H("M2002")).json()["pending"][0]
    r = client.post(f"/api/approvals/{pend['application_id']}/decision", headers=H("M2001"),
                    json={"decision": "approve"})
    assert r.status_code == 403
    r = client.post(f"/api/approvals/{pend['application_id']}/decision", headers=H("E1001"),
                    json={"decision": "approve"})
    assert r.status_code == 403


def test_21_prevent_access_to_other_employees_applications(env, client):
    mine = client.get("/api/applications", headers=H("E1002")).json()
    assert mine and all(a["employee_id"] == "E1002" for a in mine)
    aisha_app = client.get("/api/applications", headers=H("E1001")).json()[0]["id"]
    assert client.get(f"/api/applications/{aisha_app}", headers=H("E1002")).status_code == 403
    assert client.post(f"/api/applications/{aisha_app}/cancel", headers=H("E1002")).status_code == 403
    assert client.post(f"/api/applications/{aisha_app}/resume", headers=H("E1002")).status_code == 403
    assert client.get("/api/applications").status_code == 401
