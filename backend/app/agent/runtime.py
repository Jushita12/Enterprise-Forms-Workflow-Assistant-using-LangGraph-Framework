"""Agent runtime: the harness entry point that runs graphs, persists messages and metrics.

- One persistent LangGraph checkpoint thread per conversation (SQLite checkpointer).
- Turns on the same conversation are serialised with a lock (duplicate execution prevention),
  and a client message id makes retried HTTP requests idempotent.
- If the conversation is paused at the confirmation interrupt, the next input resumes it.
"""
from __future__ import annotations

import sqlite3
import threading
import time
import uuid
from collections import defaultdict
from pathlib import Path

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.errors import GraphRecursionError
from langgraph.types import Command

from app.agent.approval import build_approval_graph
from app.agent.graph import build_conversation_graph
from app.agent.state import RunContext, drop_run, register_run
from app.config import settings
from app.core import settings_store
from app.db.database import session_scope
from app.db.models import Conversation, Message, Workflow, new_id, utcnow
from app.forms import engine
from app.forms.schema import FormTemplate
from app.observability.audit import log_event
from app.services.errors import NotFound, PermissionDenied, ValidationFailure
from app.services.mock_backend import get_backend


def _describe_input(ui: dict, tpl: FormTemplate | None) -> str:
    if ui.get("kind") != "action":
        text = ui.get("text") or ""
        if ui.get("attachment"):
            text = (text + "\n" if text else "") + f"📎 {ui['attachment'].get('name', 'attachment')}"
        return text
    a = ui.get("action")
    if a == "confirm":
        return "Confirm and submit"
    if a == "cancel":
        return "Cancel"
    if a == "save_draft":
        return "Save as draft"
    if a == "edit":
        f = tpl.field(ui.get("field")) if tpl else None
        label = f.label if f else ui.get("field")
        shown = ui.get("value")
        if isinstance(shown, dict):
            shown = shown.get("name") or shown.get("start")
        return f"Edit {label}: {shown}"
    if a == "attach":
        return f"📎 {(ui.get('attachment') or {}).get('name', 'attachment')}"
    if a == "start_form":
        return f"Start form: {ui.get('form_id')}"
    if a == "resume_draft":
        return "Continue my draft"
    return a or "action"


def public_state(values: dict) -> dict:
    tpl = FormTemplate.model_validate(values["template"]) if values.get("template") else None
    rows = engine.build_preview(tpl, values.get("fields") or {}, values.get("computed") or {},
                                values.get("validation_errors") or {}) if tpl else []
    computed = values.get("computed") or {}
    return {
        "stage": values.get("stage") or "idle", "form_id": values.get("form_id"),
        "form_name": tpl.name if tpl else None, "rows": rows, "missing_fields": values.get("missing_fields") or [],
        "pending_field": values.get("pending_field"), "validation_errors": values.get("validation_errors") or {},
        "application_id": values.get("application_id"), "reference": values.get("reference"),
        "workflow_id": values.get("workflow_id"), "confirmation_status": values.get("confirmation_status") or "none",
        "submission_status": values.get("submission_status") or "none",
        "approval_required": computed.get("approval_required", False),
        "approval_reasons": computed.get("approval_reasons", []), "approver_name": computed.get("approver_name"),
        "leave_days": computed.get("leave_days"), "balance_after": computed.get("balance_after"),
        "intent": values.get("intent"), "turn": values.get("turn", 0),
    }


class AgentRuntime:
    def __init__(self, checkpoint_path: str | None = None):
        path = checkpoint_path or settings.checkpoint_db_path
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self.saver = SqliteSaver(self._conn)
        self.saver.setup()
        self.graph = build_conversation_graph().compile(checkpointer=self.saver)
        self.approval_graph = build_approval_graph().compile(checkpointer=self.saver)
        self._locks: dict[str, threading.Lock] = defaultdict(threading.Lock)
        self._locks_guard = threading.Lock()

    def close(self):
        try:
            self._conn.close()
        except Exception:
            pass

    def _lock(self, key: str) -> threading.Lock:
        with self._locks_guard:
            return self._locks[key]

    # ------------------------------------------------------------ conversations
    def create_conversation(self, employee_id: str, title: str = "New conversation") -> dict:
        with session_scope() as s:
            c = Conversation(id=new_id("conv_"), employee_id=employee_id, title=title)
            s.add(c)
            s.flush()
            return {"id": c.id, "title": c.title, "created_at": c.created_at.isoformat(),
                    "updated_at": c.updated_at.isoformat()}

    def _check_owner(self, conversation_id: str, employee_id: str) -> Conversation:
        with session_scope() as s:
            c = s.get(Conversation, conversation_id)
            if not c:
                raise NotFound("Conversation not found")
            if c.employee_id != employee_id:
                raise PermissionDenied("This conversation belongs to another employee")
            return c

    def conversation_state(self, conversation_id: str, employee_id: str) -> dict:
        self._check_owner(conversation_id, employee_id)
        snap = self.graph.get_state({"configurable": {"thread_id": conversation_id}})
        values = snap.values or {}
        st = public_state(values)
        st["paused_for_confirmation"] = bool(snap.interrupts)
        return st

    def clear_conversation(self, conversation_id: str, employee_id: str) -> None:
        self._check_owner(conversation_id, employee_id)
        with self._lock(conversation_id):
            self.saver.delete_thread(conversation_id)
            with session_scope() as s:
                s.query(Message).filter(Message.conversation_id == conversation_id).delete()
                c = s.get(Conversation, conversation_id)
                c.title = "New conversation"
                c.updated_at = utcnow()
        log_event("conversation_cleared", conversation_id=conversation_id, employee_id=employee_id)

    # ------------------------------------------------------------ turns
    def handle(self, conversation_id: str, employee_id: str, user_input: dict, client_id: str | None = None) -> dict:
        backend = get_backend()
        employee = backend.employees.get_profile(employee_id)
        self._check_owner(conversation_id, employee_id)
        lock = self._lock(conversation_id)
        if not lock.acquire(timeout=60):
            raise ValidationFailure("Another request for this conversation is still running.")
        try:
            if client_id:
                prior = self._find_client_reply(conversation_id, client_id)
                if prior:
                    return prior
            config = {"configurable": {"thread_id": conversation_id}}
            snap = self.graph.get_state(config)
            tpl = FormTemplate.model_validate(snap.values["template"]) if (snap.values or {}).get("template") else None
            with session_scope() as s:
                um = Message(conversation_id=conversation_id, role="user", content=_describe_input(user_input, tpl),
                             meta={"client_id": client_id, "input": {k: v for k, v in user_input.items()
                                                                     if k != "attachment"}})
                s.add(um)
            log_event("user_message", conversation_id=conversation_id,
                      workflow_id=(snap.values or {}).get("workflow_id"), employee_id=employee_id,
                      payload={"kind": user_input.get("kind"), "text": user_input.get("text", "")[:500],
                               "action": user_input.get("action")})

            with session_scope() as s:
                from sqlalchemy import func as _f
                from app.db.models import ExecutionLog
                log_mark = s.query(_f.max(ExecutionLog.id)).scalar() or 0
            run_key = uuid.uuid4().hex
            run = RunContext(employee=employee)
            register_run(run_key, run)
            agent_cfg = settings_store.get("agent") or {}
            config = {"configurable": {"thread_id": conversation_id, "run_key": run_key},
                      "recursion_limit": int(agent_cfg.get("max_steps", 40))}
            t0 = time.perf_counter()
            error_text = None
            try:
                if snap.interrupts:
                    self.graph.invoke(Command(resume=user_input), config)
                else:
                    self.graph.invoke({"user_input": user_input, "conversation_id": conversation_id,
                                       "employee_id": employee_id}, config)
            except GraphRecursionError:
                error_text = ("I stopped because this request needed more steps than allowed. Your form data is "
                              "safe. Please try rephrasing or continue step by step.")
                log_event("execution_limit", conversation_id=conversation_id, employee_id=employee_id,
                          status="error", error="recursion limit reached")
            except Exception as exc:  # never lose the user's data because of one bad turn
                error_text = "Sorry, something went wrong on my side. Your information is saved; please try again."
                log_event("turn_error", conversation_id=conversation_id, employee_id=employee_id, status="error",
                          error=repr(exc))
            finally:
                drop_run(run_key)
            duration_ms = (time.perf_counter() - t0) * 1000
            snap2 = self.graph.get_state({"configurable": {"thread_id": conversation_id}})
            values = snap2.values or {}
            parts = values.get("response_parts") or []
            text = error_text or "\n\n".join(p for p in parts if p) or "Okay."
            stats = run.stats
            meta = {
                "cards": (values.get("cards") or []) if not error_text else [],
                "suggestions": values.get("suggestions") or [],
                "stage": values.get("stage"), "intent": values.get("intent"),
                "intent_source": values.get("intent_source"), "workflow_id": values.get("workflow_id"),
                "client_id": client_id,
                "trace": stats.nodes, "duration_ms": round(duration_ms, 1), "tool_calls": stats.tool_calls,
                "retries": stats.retries, "tokens": stats.tokens,
                "paused_for_confirmation": bool(snap2.interrupts),
            }
            with session_scope() as s:
                am = Message(conversation_id=conversation_id, role="assistant", content=text, meta=meta)
                s.add(am)
                c = s.get(Conversation, conversation_id)
                if c.title == "New conversation" and user_input.get("text"):
                    c.title = user_input["text"][:60]
                elif c.title == "New conversation" and values.get("template"):
                    c.title = values["template"]["name"]
                c.updated_at = utcnow()
                s.flush()
                msg = {"id": am.id, "role": "assistant", "content": text, "meta": meta,
                       "created_at": am.created_at.isoformat()}
            log_event("agent_response", conversation_id=conversation_id, workflow_id=values.get("workflow_id"),
                      employee_id=employee_id, duration_ms=duration_ms,
                      payload={"chars": len(text), "nodes": len(stats.nodes), "tool_calls": stats.tool_calls,
                               "tokens": stats.tokens})
            self._update_metrics(values.get("workflow_id"), stats, duration_ms, values)
            if values.get("workflow_id"):
                # Events logged before the workflow existed in this turn belong to it too.
                from app.db.models import ExecutionLog
                with session_scope() as s:
                    s.query(ExecutionLog).filter(ExecutionLog.id > log_mark,
                                                 ExecutionLog.conversation_id == conversation_id,
                                                 ExecutionLog.workflow_id.is_(None)) \
                        .update({"workflow_id": values["workflow_id"]}, synchronize_session=False)
            st = public_state(values)
            st["paused_for_confirmation"] = bool(snap2.interrupts)
            return {"message": msg, "state": st}
        finally:
            lock.release()

    def _find_client_reply(self, conversation_id: str, client_id: str) -> dict | None:
        with session_scope() as s:
            rows = (s.query(Message).filter(Message.conversation_id == conversation_id)
                    .order_by(Message.id.desc()).limit(30).all())
            for m in rows:
                if m.role == "assistant" and (m.meta or {}).get("client_id") == client_id:
                    st = self.conversation_state(conversation_id, s.get(Conversation, conversation_id).employee_id)
                    return {"message": {"id": m.id, "role": "assistant", "content": m.content, "meta": m.meta,
                                        "created_at": m.created_at.isoformat()}, "state": st, "deduplicated": True}
        return None

    def _update_metrics(self, workflow_id: str | None, stats, duration_ms: float, values: dict) -> None:
        if not workflow_id:
            return
        with session_scope() as s:
            wf = s.get(Workflow, workflow_id)
            if not wf:
                return
            m = dict(wf.metrics or {})
            m["turns"] = m.get("turns", 0) + 1
            m["node_executions"] = m.get("node_executions", 0) + len(stats.nodes)
            m["tool_calls"] = m.get("tool_calls", 0) + stats.tool_calls
            m["retries"] = m.get("retries", 0) + stats.retries
            m["validation_errors"] = m.get("validation_errors", 0) + stats.validation_errors
            m["clarification_turns"] = m.get("clarification_turns", 0) + stats.clarifications
            m["errors"] = m.get("errors", 0) + len(stats.errors)
            for k, v in stats.tokens.items():
                m[f"tokens_{k}"] = m.get(f"tokens_{k}", 0) + v
            m["total_response_ms"] = round(m.get("total_response_ms", 0) + duration_ms, 1)
            m["avg_response_ms"] = round(m["total_response_ms"] / m["turns"], 1)
            m["submission_status"] = values.get("submission_status") or "none"
            if stats.retries or stats.errors:
                m["had_failures"] = True
            if m.get("had_failures") and values.get("submission_status") == "succeeded":
                m["recovery_status"] = "recovered"
            elif m.get("had_failures"):
                m["recovery_status"] = "unrecovered"
            else:
                m.setdefault("recovery_status", "n/a")
            wf.metrics = m
            if not wf.application_id and values.get("application_id"):
                wf.application_id = values["application_id"]

    # ------------------------------------------------------------ approvals
    def _approval_config(self, application_id: str) -> dict:
        return {"configurable": {"thread_id": f"approval:{application_id}"}}

    def start_approval(self, application_id: str, employee_id: str, conversation_id: str | None,
                       form_workflow_id: str | None, reasons: list[str]) -> dict:
        app = get_backend().applications.get(application_id)
        if app and app.get("approval_reasons"):
            reasons = app["approval_reasons"]
        wid = new_id("wf_")
        with session_scope() as s:
            s.add(Workflow(id=wid, kind="approval", conversation_id=conversation_id, employee_id=employee_id,
                           form_id=app["form_id"] if app else None, application_id=application_id,
                           status="pending_approval", stage="requesting", current_node="request_manager_approval"))
        log_event("workflow_started", conversation_id=conversation_id, workflow_id=wid, employee_id=employee_id,
                  node="request_manager_approval", payload={"kind": "approval", "application_id": application_id})
        state = {"application_id": application_id, "employee_id": employee_id, "conversation_id": conversation_id,
                 "form_workflow_id": form_workflow_id, "workflow_id": wid, "reasons": reasons,
                 "idempotency_key": f"approval:{application_id}:1", "rounds": 0}
        try:
            self.approval_graph.invoke(state, self._approval_config(application_id))
        except Exception as exc:
            self._fail_workflow(wid, f"Approval routing failed: {exc}")
            return {"ok": False, "workflow_id": wid, "error": str(exc)}
        snap = self.approval_graph.get_state(self._approval_config(application_id))
        approval = (snap.values or {}).get("approval") or {}
        with session_scope() as s:
            wf = s.get(Workflow, wid)
            wf.stage = "awaiting_approver"
            wf.status = "pending_approval"
        return {"ok": True, "workflow_id": wid, "approver_name": approval.get("approver_name"),
                "approver_id": approval.get("approver_id")}

    def _fail_workflow(self, wid: str, error: str) -> None:
        with session_scope() as s:
            wf = s.get(Workflow, wid)
            if wf:
                wf.status = "failed"
                wf.error = error[:2000]
                wf.updated_at = utcnow()
        log_event("workflow_failed", workflow_id=wid, status="error", error=error)

    def _ensure_approval_thread(self, application_id: str) -> None:
        """Applications created outside the assistant (seed data) get an approval thread on demand."""
        cfg = self._approval_config(application_id)
        snap = self.approval_graph.get_state(cfg)
        if snap.values:
            return
        app = get_backend().applications.get(application_id)
        self.start_approval(application_id, app["employee_id"], app.get("conversation_id"),
                            app.get("workflow_id"), app.get("approval_reasons") or [])

    def decide(self, application_id: str, actor: dict, action: str, comment: str = "") -> dict:
        backend = get_backend()
        app = backend.applications.get(application_id)
        if not app:
            raise NotFound("Application not found")
        is_admin = "admin" in actor.get("roles", [])
        if "approver" not in actor.get("roles", []) and not is_admin:
            raise PermissionDenied("Only approvers can decide on applications")
        if app.get("approver_id") != actor["id"] and not is_admin:
            raise PermissionDenied("You are not the approver for this application")
        if app["employee_id"] == actor["id"]:
            raise PermissionDenied("You cannot approve your own application")
        if app["status"] != "Pending Approval":
            raise ValidationFailure(f"Application is {app['status']}, not pending approval")
        if action not in ("approve", "reject", "request_info"):
            raise ValidationFailure("Unknown decision")
        if action in ("reject", "request_info") and not comment.strip():
            raise ValidationFailure("Please give a reason")
        with self._lock(f"approval:{application_id}"):
            self._ensure_approval_thread(application_id)
            cfg = self._approval_config(application_id)
            snap = self.approval_graph.get_state(cfg)
            if not snap.interrupts:
                raise ValidationFailure("The approval workflow is not waiting for a decision (it may have failed; "
                                        "retry it from the Workflow Monitor).")
            self.approval_graph.invoke(Command(resume={"action": action, "actor_id": actor["id"],
                                                       "comment": comment}), cfg)
        return backend.applications.get(application_id)

    def provide_info(self, application_id: str, employee: dict, text: str) -> dict:
        backend = get_backend()
        app = backend.applications.get(application_id)
        if not app:
            raise NotFound("Application not found")
        if app["employee_id"] != employee["id"]:
            raise PermissionDenied("You can only respond on your own applications")
        latest = backend.approvals.latest(application_id)
        if not latest or latest["status"] != "info_requested":
            raise ValidationFailure("No information has been requested for this application")
        if not text.strip():
            raise ValidationFailure("Please enter a response")
        with self._lock(f"approval:{application_id}"):
            self.approval_graph.invoke(Command(resume={"action": "info_provided", "actor_id": employee["id"],
                                                       "comment": text}), self._approval_config(application_id))
        return backend.applications.get(application_id)

    def retry_workflow(self, workflow_id: str) -> dict:
        with session_scope() as s:
            wf = s.get(Workflow, workflow_id)
            if not wf:
                raise NotFound("Workflow not found")
            kind, app_id, status = wf.kind, wf.application_id, wf.status
        if status != "failed":
            raise ValidationFailure("Only failed workflows can be retried")
        if kind != "approval":
            raise ValidationFailure("Form workflows are retried by the employee from the conversation (Submit again). "
                                    "Retrying is idempotent.")
        cfg = self._approval_config(app_id)
        log_event("workflow_retry", workflow_id=workflow_id, payload={"application_id": app_id})
        try:
            self.approval_graph.invoke(None, cfg)
        except Exception as exc:
            self._fail_workflow(workflow_id, f"Retry failed: {exc}")
            return {"ok": False, "error": str(exc)}
        with session_scope() as s:
            wf = s.get(Workflow, workflow_id)
            wf.status = "pending_approval"
            wf.error = ""
            wf.stage = "awaiting_approver"
        return {"ok": True}

    def cancel_workflow(self, workflow_id: str, actor: dict) -> dict:
        with session_scope() as s:
            wf = s.get(Workflow, workflow_id)
            if not wf:
                raise NotFound("Workflow not found")
            if wf.employee_id != actor["id"] and "admin" not in actor.get("roles", []):
                raise PermissionDenied("You cannot cancel this workflow")
            if wf.status in ("completed", "cancelled"):
                raise ValidationFailure("Workflow already finished")
            app_id = wf.application_id
            wf.status = "cancelled"
            wf.ended_at = utcnow()
        if app_id:
            app = get_backend().applications.get(app_id)
            if app and app["status"] in ("Draft", "Awaiting Confirmation", "Failed"):
                get_backend().applications.set_status(app_id, "Cancelled", actor=actor["id"],
                                                      detail="Workflow cancelled")
        log_event("workflow_cancelled", workflow_id=workflow_id, employee_id=actor["id"])
        return {"ok": True}


_runtime: AgentRuntime | None = None
_runtime_lock = threading.Lock()


def get_runtime() -> AgentRuntime:
    global _runtime
    with _runtime_lock:
        if _runtime is None:
            _runtime = AgentRuntime()
        return _runtime


def reset_runtime(checkpoint_path: str | None = None) -> AgentRuntime:
    global _runtime
    with _runtime_lock:
        if _runtime is not None:
            _runtime.close()
        _runtime = AgentRuntime(checkpoint_path)
        return _runtime
