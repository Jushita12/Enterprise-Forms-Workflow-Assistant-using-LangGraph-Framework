"""Approval workflow graph: request -> wait for approver (interrupt) -> apply decision -> finalise.

Runs on its own checkpointed thread ('approval:<application_id>') so it can pause for
days and resume after a restart without touching the conversation thread or repeating
the submission.
"""
from __future__ import annotations

from langgraph.graph import END, START, StateGraph
from langgraph.types import RetryPolicy, interrupt

from app.agent.instrument import instrumented
from app.agent.state import ApprovalState
from app.db.database import session_scope
from app.db.models import Message, Workflow, utcnow
from app.harness.context import ExecutionContext
from app.harness.executor import execute_tool
from app.observability.audit import log_event
from app.services.errors import TransientServiceError
from app.services.mock_backend import get_backend


class ApprovalRoutingError(TransientServiceError):
    code = "approval_routing_failed"


def notify(conversation_id: str | None, text: str, card: dict | None = None) -> None:
    if not conversation_id:
        return
    with session_scope() as s:
        s.add(Message(conversation_id=conversation_id, role="assistant", content=text,
                      meta={"notification": True, "cards": [card] if card else []}))


@instrumented("request_manager_approval")
def request_node(state: ApprovalState, config) -> dict:
    backend = get_backend()
    existing = backend.approvals.latest(state["application_id"])
    if existing and existing["status"] in ("pending", "info_requested"):
        name = backend.employees.get_profile(existing["approver_id"])["name"]
        return {"approval": {**existing, "approver_name": name}}
    employee = backend.employees.get_profile(state["employee_id"])
    ctx = ExecutionContext(employee=employee, conversation_id=state.get("conversation_id"),
                           workflow_id=state.get("workflow_id"), node="request_manager_approval",
                           stage="pending_approval")
    res = execute_tool("request_manager_approval", {
        "employee_id": state["employee_id"], "application_id": state["application_id"],
        "reasons": state.get("reasons") or ["Approval required by policy"],
        "idempotency_key": state["idempotency_key"], "workflow_id": state.get("workflow_id")}, ctx)
    if not res.ok:
        backend.applications.set_status(state["application_id"], "Pending Approval",
                                        stage="Approval request failed - retry pending", detail=res.error)
        raise ApprovalRoutingError(res.error)
    backend.applications.set_status(state["application_id"], "Pending Approval",
                                    stage=f"Waiting for {res.output.get('approver_name')}",
                                    detail="Approval requested")
    return {"approval": res.output}


@instrumented("await_approver_decision")
def await_node(state: ApprovalState, config) -> dict:
    decision = interrupt({"type": "approval", "application_id": state["application_id"],
                          "approver_id": (state.get("approval") or {}).get("approver_id")})
    return {"decision": decision}


@instrumented("apply_decision")
def apply_node(state: ApprovalState, config) -> dict:
    backend = get_backend()
    d = state.get("decision") or {}
    action = d.get("action")
    app = backend.applications.get(state["application_id"])
    actor = d.get("actor_id", "system")
    comment = d.get("comment") or ""
    actor_name = backend.employees.get_profile(actor)["name"] if actor != "system" else "System"
    ref = app.get("reference")
    rounds = (state.get("rounds") or 0) + 1
    if app["status"] in ("Approved", "Rejected", "Cancelled"):
        # Decision already applied (e.g. duplicate resume). Never repeat side effects.
        return {"outcome": app["status"].lower(), "rounds": rounds}
    if action == "approve":
        backend.approvals.decide(state["application_id"], actor, "approved", comment)
        backend.applications.set_status(state["application_id"], "Approved", stage=f"Approved by {actor_name}",
                                        actor=actor, detail=comment or "Approved")
        notify(state.get("conversation_id"), f"Good news: **{ref}** was approved by {actor_name}."
               + (f" Comment: \"{comment}\"" if comment else ""),
               {"type": "approval_update", "reference": ref, "status": "Approved", "approver": actor_name,
                "comment": comment, "application_id": state["application_id"]})
        outcome = "approved"
    elif action == "reject":
        backend.approvals.decide(state["application_id"], actor, "rejected", comment)
        backend.applications.set_status(state["application_id"], "Rejected", stage=f"Rejected by {actor_name}",
                                        actor=actor, detail=comment, rejection_reason=comment)
        notify(state.get("conversation_id"), f"**{ref}** was rejected by {actor_name}. Reason: {comment or 'none given'}.",
               {"type": "approval_update", "reference": ref, "status": "Rejected", "approver": actor_name,
                "comment": comment, "application_id": state["application_id"]})
        outcome = "rejected"
    elif action == "request_info":
        backend.approvals.decide(state["application_id"], actor, "info_requested", comment)
        backend.applications.set_status(state["application_id"], "Pending Approval",
                                        stage=f"More information requested by {actor_name}", actor=actor,
                                        detail=comment)
        notify(state.get("conversation_id"), f"{actor_name} needs more information about **{ref}**: \"{comment}\". "
               "You can reply from My Applications.",
               {"type": "approval_update", "reference": ref, "status": "Information requested",
                "approver": actor_name, "comment": comment, "application_id": state["application_id"]})
        outcome = "info_requested"
    elif action == "info_provided":
        backend.approvals.reopen(state["application_id"])
        backend.applications.add_event(state["application_id"], "info_provided", actor, comment)
        backend.applications.set_status(state["application_id"], "Pending Approval",
                                        stage="Waiting for approver (information provided)", actor=actor,
                                        detail="Employee provided more information")
        outcome = "waiting"
    else:
        outcome = "waiting"
    log_event("approval_decision", conversation_id=state.get("conversation_id"), workflow_id=state.get("workflow_id"),
              employee_id=state.get("employee_id"), node="apply_decision",
              payload={"action": action, "actor": actor, "outcome": outcome, "reference": ref})
    return {"outcome": outcome, "rounds": rounds}


@instrumented("finalize_approval")
def finalize_node(state: ApprovalState, config) -> dict:
    with session_scope() as s:
        for wid in (state.get("workflow_id"), state.get("form_workflow_id")):
            wf = s.get(Workflow, wid) if wid else None
            if wf:
                wf.status = "completed"
                wf.stage = state.get("outcome", "")
                wf.ended_at = utcnow()
                wf.updated_at = utcnow()
    return {}


def route_after_apply(state: ApprovalState) -> str:
    return "finalize_approval" if state.get("outcome") in ("approved", "rejected", "cancelled") \
        else "await_approver_decision"


def build_approval_graph() -> StateGraph:
    g = StateGraph(ApprovalState)
    g.add_node("request_manager_approval", request_node,
               retry_policy=RetryPolicy(max_attempts=2, initial_interval=0.1, jitter=False,
                                        retry_on=ApprovalRoutingError))
    g.add_node("await_approver_decision", await_node)
    g.add_node("apply_decision", apply_node)
    g.add_node("finalize_approval", finalize_node)
    g.add_edge(START, "request_manager_approval")
    g.add_edge("request_manager_approval", "await_approver_decision")
    g.add_edge("await_approver_decision", "apply_decision")
    g.add_conditional_edges("apply_decision", route_after_apply,
                            ["finalize_approval", "await_approver_decision"])
    g.add_edge("finalize_approval", END)
    return g
