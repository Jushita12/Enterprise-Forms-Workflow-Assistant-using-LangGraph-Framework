"""State and recovery tests 22-27."""
from __future__ import annotations

from app.agent.runtime import reset_runtime
from app.core import settings_store
from app.db.database import session_scope
from app.db.models import Application, ExecutionLog, Workflow
from app.services import failures
from app.services.mock_backend import get_backend


def _fail(ftype: str, tools: list[str], max_consecutive: int = 1, probability: float = 1.0):
    settings_store.put("failure_simulation", {"enabled": True, "failure_type": ftype, "probability": probability,
                                              "target_tools": tools, "max_consecutive_failures": max_consecutive,
                                              "slow_ms": 0})
    failures.reset_counters()


def _no_fail():
    settings_store.put("failure_simulation", {"enabled": False, "failure_type": "service_unavailable",
                                              "probability": 1.0, "target_tools": [],
                                              "max_consecutive_failures": 1, "slow_ms": 0})
    failures.reset_counters()


def test_22_save_incomplete_draft(chat):
    c = chat("E1001")
    c.say("I want to apply for annual leave")
    c.say("21 December to 23 December")
    c.say("save it as a draft")
    assert "draft" in c.text.lower()
    app = get_backend().applications.get(c.state["application_id"])
    assert app["status"] == "Draft"
    assert app["data"]["leave_type"] == "annual" and app["data"]["start_date"] == "2026-12-21"


def test_23_resume_existing_draft(chat):
    c = chat("E1001")
    c.say("I want to apply for annual leave")
    c.say("21 December to 23 December")
    draft_id = c.state["application_id"]
    # employee closes the browser; later, a new conversation
    c2 = chat("E1001")
    c2.say("I started a leave application yesterday. Can I continue it?")
    assert c2.state["application_id"] == draft_id
    assert c2.field("start_date") == "2026-12-21"
    assert c2.state["pending_field"] == "reason"  # continues at the right step
    assert "restored" in c2.text
    c2.say("Christmas with family")
    c2.say("0123456789")
    assert c2.state["stage"] == "awaiting_confirmation"


def test_24_restore_workflow_after_interruption(chat, env, tmp_path):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    assert c.state["stage"] == "awaiting_confirmation"
    # simulate a server restart: brand-new runtime reading the same checkpoint file
    rt2 = reset_runtime(str(tmp_path / "checkpoints.db"))
    c.rt = rt2
    st = rt2.conversation_state(c.conversation_id, "E1001")
    assert st["stage"] == "awaiting_confirmation" and st["paused_for_confirmation"]
    c.act("confirm")
    assert c.state["stage"] == "submitted"
    assert c.trace[0] == "human_confirmation"  # resumed from the interrupt, not restarted


def test_25_recover_from_backend_timeout(chat):
    _fail("api_timeout", ["calculate_leave_days", "check_leave_policy"], max_consecutive=1)
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.last["message"]["meta"]["retries"] >= 2
    with session_scope() as s:
        assert s.query(ExecutionLog).filter(ExecutionLog.event_type == "tool_retry").count() >= 2
    _no_fail()


def test_26_prevent_duplicate_submission_after_retry(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    # backend processes the submission but every response times out, beyond the retry limit
    _fail("submission_timeout_after_success", [], max_consecutive=0)
    c.act("confirm")
    assert c.state["stage"] == "failed_submission"
    assert "won't create a duplicate" in c.text
    _no_fail()
    c.act("confirm")  # employee retries
    assert c.state["stage"] == "submitted"
    assert "already received" in c.text
    with session_scope() as s:
        rows = s.query(Application).filter(Application.employee_id == "E1001",
                                           Application.start_date == "2026-12-14").all()
        assert len(rows) == 1 and rows[0].reference == c.state["reference"]
    # a third click does nothing
    c.act("confirm")
    assert "already submitted" in c.text


def test_26b_timeout_after_success_recovered_by_harness_retry(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    _fail("submission_timeout_after_success", [], max_consecutive=1)
    c.act("confirm")
    assert c.state["stage"] == "submitted"
    with session_scope() as s:
        assert s.query(Application).filter(Application.start_date == "2026-12-14").count() == 1
    _no_fail()


def test_27_preserve_form_state_after_failure(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    before = {r["id"]: r["value"] for r in c.state["rows"]}
    _fail("service_unavailable", ["submit_leave_application"], max_consecutive=0)
    c.act("confirm")
    assert c.state["stage"] == "failed_submission"
    assert {r["id"]: r["value"] for r in c.state["rows"]} == before
    assert get_backend().applications.get(c.state["application_id"])["status"] == "Failed"
    with session_scope() as s:
        assert s.get(Workflow, c.state["workflow_id"]).status == "failed"
    _no_fail()
    c.say("retry")
    assert c.state["stage"] == "submitted"
    with session_scope() as s:
        wf = s.get(Workflow, c.state["workflow_id"])
        assert wf.status == "completed" and wf.metrics["recovery_status"] == "recovered"


def test_permission_error_not_retried(chat):
    _fail("permission_denied", ["check_date_conflicts"], max_consecutive=0)
    c = chat("E1001")
    c.say("annual leave 14 Dec, reason: errands, contact 0123456789")
    assert c.last["message"]["meta"]["retries"] == 0
    assert "Nothing you've entered has been lost" in c.text
    _no_fail()
    c.say("try again")
    assert c.state["stage"] == "awaiting_confirmation"


def test_approval_service_unavailable_then_retry(chat, env):
    _fail("approval_unavailable", [], max_consecutive=0)
    c = chat("E1003")
    c.say("annual leave 14 Dec, reason: bank appointment, contact 0167789021")
    c.act("confirm")
    assert c.state["reference"]  # submission itself succeeded
    assert "approval service didn't respond" in c.text
    with session_scope() as s:
        wf = s.query(Workflow).filter(Workflow.kind == "approval",
                                      Workflow.application_id == c.state["application_id"]).one()
        assert wf.status == "failed"
        wid = wf.id
    _no_fail()
    assert env.retry_workflow(wid)["ok"]
    approver = get_backend().employees.get_profile("M2002")
    env.decide(c.state["application_id"], approver, "approve", "")
    assert get_backend().applications.get(c.state["application_id"])["status"] == "Approved"
