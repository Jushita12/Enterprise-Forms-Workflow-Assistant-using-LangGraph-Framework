"""Administrator endpoints: workflow monitor, execution logs, metrics and settings."""
from __future__ import annotations

import csv
import io
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse

from app.agent.graph import NODE_LABELS
from app.agent.runtime import get_runtime
from app.api.deps import current_employee, require_admin
from app.core import settings_store
from app.db.database import session_scope
from app.db.models import ExecutionLog, Workflow
from app.services import failures

router = APIRouter(prefix="/api")


def admin(emp: dict = Depends(current_employee)) -> dict:
    return require_admin(emp)


def wf_to_dict(w: Workflow) -> dict:
    end = w.ended_at or w.updated_at
    return {"id": w.id, "kind": w.kind, "conversation_id": w.conversation_id, "employee_id": w.employee_id,
            "form_id": w.form_id, "application_id": w.application_id, "status": w.status,
            "current_node": w.current_node, "current_node_label": NODE_LABELS.get(w.current_node, w.current_node),
            "stage": w.stage, "error": w.error, "metrics": w.metrics or {},
            "started_at": w.started_at.isoformat(), "updated_at": w.updated_at.isoformat(),
            "ended_at": w.ended_at.isoformat() if w.ended_at else None,
            "duration_ms": round((end - w.started_at).total_seconds() * 1000, 1) if end else None}


def log_to_dict(r: ExecutionLog) -> dict:
    return {"id": r.id, "ts": r.ts.isoformat(), "conversation_id": r.conversation_id, "workflow_id": r.workflow_id,
            "employee_id": r.employee_id, "node": r.node, "node_label": NODE_LABELS.get(r.node, r.node),
            "event_type": r.event_type, "tool_name": r.tool_name, "status": r.status, "duration_ms": r.duration_ms,
            "error": r.error, "payload": r.payload}


# ------------------------------------------------------------------ workflows
@router.get("/workflows")
def list_workflows(status: str | None = None, kind: str | None = None, employee_id: str | None = None,
                   _: dict = Depends(admin)):
    with session_scope() as s:
        q = s.query(Workflow)
        if status:
            q = q.filter(Workflow.status == status)
        if kind:
            q = q.filter(Workflow.kind == kind)
        if employee_id:
            q = q.filter(Workflow.employee_id == employee_id)
        rows = q.order_by(Workflow.updated_at.desc()).limit(300).all()
        items = [wf_to_dict(w) for w in rows]
    counts: dict[str, int] = {}
    with session_scope() as s:
        for (st,) in s.query(Workflow.status).all():
            counts[st] = counts.get(st, 0) + 1
    return {"items": items, "counts": counts}


@router.get("/workflows/{workflow_id}")
def workflow_detail(workflow_id: str, _: dict = Depends(admin)):
    with session_scope() as s:
        w = s.get(Workflow, workflow_id)
        if not w:
            raise HTTPException(404, "Workflow not found")
        d = wf_to_dict(w)
        logs = (s.query(ExecutionLog).filter(ExecutionLog.workflow_id == workflow_id)
                .order_by(ExecutionLog.id).all())
        d["events"] = [log_to_dict(r) for r in logs]
    seq = []
    for e in d["events"]:
        if e["event_type"] in ("node", "node_error", "node_interrupt"):
            status = {"node": "ok", "node_error": "error", "node_interrupt": "paused"}[e["event_type"]]
            if seq and seq[-1]["node"] == e["node"] and seq[-1]["status"] == status:
                continue
            seq.append({"node": e["node"], "label": e["node_label"], "status": status, "ts": e["ts"],
                        "duration_ms": e["duration_ms"], "error": e["error"]})
    d["sequence"] = seq
    return d


@router.post("/workflows/{workflow_id}/retry")
def retry_workflow(workflow_id: str, _: dict = Depends(admin)):
    return get_runtime().retry_workflow(workflow_id)


@router.post("/workflows/{workflow_id}/cancel")
def cancel_workflow(workflow_id: str, emp: dict = Depends(current_employee)):
    return get_runtime().cancel_workflow(workflow_id, emp)


# ------------------------------------------------------------------ logs
@router.get("/logs")
def list_logs(employee_id: str | None = None, workflow_id: str | None = None, conversation_id: str | None = None,
              status: str | None = None, tool: str | None = None, event_type: str | None = None,
              date_from: str | None = None, date_to: str | None = None, limit: int = Query(200, le=1000),
              offset: int = 0, _: dict = Depends(admin)):
    with session_scope() as s:
        q = s.query(ExecutionLog)
        if employee_id:
            q = q.filter(ExecutionLog.employee_id == employee_id)
        if workflow_id:
            q = q.filter(ExecutionLog.workflow_id == workflow_id)
        if conversation_id:
            q = q.filter(ExecutionLog.conversation_id == conversation_id)
        if status:
            q = q.filter(ExecutionLog.status == status)
        if tool:
            q = q.filter(ExecutionLog.tool_name == tool)
        if event_type:
            q = q.filter(ExecutionLog.event_type == event_type)
        if date_from:
            q = q.filter(ExecutionLog.ts >= datetime.fromisoformat(date_from))
        if date_to:
            q = q.filter(ExecutionLog.ts < datetime.fromisoformat(date_to) + timedelta(days=1))
        total = q.count()
        rows = q.order_by(ExecutionLog.id.desc()).offset(offset).limit(limit).all()
        facets = {
            "event_types": sorted({e for (e,) in s.query(ExecutionLog.event_type).distinct().all()}),
            "tools": sorted({t for (t,) in s.query(ExecutionLog.tool_name).distinct().all() if t}),
            "statuses": sorted({t for (t,) in s.query(ExecutionLog.status).distinct().all() if t}),
        }
        return {"total": total, "items": [log_to_dict(r) for r in rows], "facets": facets}


@router.get("/logs/trace")
def trace(workflow_id: str | None = None, conversation_id: str | None = None, _: dict = Depends(admin)):
    if not workflow_id and not conversation_id:
        raise HTTPException(422, "workflow_id or conversation_id required")
    with session_scope() as s:
        q = s.query(ExecutionLog)
        q = q.filter(ExecutionLog.workflow_id == workflow_id) if workflow_id else \
            q.filter(ExecutionLog.conversation_id == conversation_id)
        return [log_to_dict(r) for r in q.order_by(ExecutionLog.id).limit(2000).all()]


# ------------------------------------------------------------------ metrics
def _metrics_rows() -> list[dict]:
    with session_scope() as s:
        rows = s.query(Workflow).filter(Workflow.kind == "form").all()
        return [wf_to_dict(w) for w in rows]


@router.get("/metrics/summary")
def metrics_summary(_: dict = Depends(admin)):
    rows = _metrics_rows()
    finished = [r for r in rows if r["status"] in ("completed", "failed", "cancelled", "pending_approval")]
    n = len(finished) or 1
    ok = [r for r in finished if r["status"] in ("completed", "pending_approval")]
    failed = [r for r in finished if r["status"] == "failed"]
    durations = [r["duration_ms"] for r in ok if r["duration_ms"]]

    def avg(key):
        vals = [r["metrics"].get(key, 0) for r in rows if r["metrics"]]
        return round(sum(vals) / len(vals), 2) if vals else 0

    by_status: dict[str, int] = {}
    by_form: dict[str, dict] = {}
    for r in rows:
        by_status[r["status"]] = by_status.get(r["status"], 0) + 1
        f = by_form.setdefault(r["form_id"] or "unknown", {"total": 0, "completed": 0, "failed": 0})
        f["total"] += 1
        if r["status"] in ("completed", "pending_approval"):
            f["completed"] += 1
        if r["status"] == "failed":
            f["failed"] += 1
    with session_scope() as s:
        errs = s.query(ExecutionLog.error).filter(ExecutionLog.status == "error", ExecutionLog.error != "").all()
    failure_breakdown: dict[str, int] = {}
    for (e,) in errs:
        code = e.split(":")[0][:40]
        failure_breakdown[code] = failure_breakdown.get(code, 0) + 1
    return {
        "workflows": len(rows), "finished": len(finished),
        "success_pct": round(100 * len(ok) / n, 1) if finished else 0,
        "failure_pct": round(100 * len(failed) / n, 1) if finished else 0,
        "avg_completion_ms": round(sum(durations) / len(durations), 1) if durations else 0,
        "avg_tool_calls": avg("tool_calls"), "avg_clarification_turns": avg("clarification_turns"),
        "avg_node_executions": avg("node_executions"), "avg_response_ms": avg("avg_response_ms"),
        "total_retries": sum(r["metrics"].get("retries", 0) for r in rows),
        "total_tokens": sum(r["metrics"].get("tokens_total_tokens", 0) for r in rows),
        "by_status": by_status, "by_form": by_form, "failure_breakdown": failure_breakdown,
    }


METRIC_COLUMNS = ["id", "form_id", "employee_id", "status", "stage", "started_at", "ended_at", "duration_ms",
                  "turns", "avg_response_ms", "node_executions", "tool_calls", "retries", "validation_errors",
                  "clarification_turns", "tokens_total_tokens", "submission_status", "recovery_status"]


@router.get("/metrics/export")
def metrics_export(format: str = "csv", _: dict = Depends(admin)):
    rows = []
    for r in _metrics_rows():
        flat = {k: r.get(k) for k in METRIC_COLUMNS if k in r}
        for k in METRIC_COLUMNS:
            if k not in flat:
                flat[k] = r["metrics"].get(k)
        rows.append(flat)
    if format == "json":
        return rows
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=METRIC_COLUMNS)
    w.writeheader()
    w.writerows(rows)
    buf.seek(0)
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv",
                             headers={"Content-Disposition": "attachment; filename=workflow_metrics.csv"})


# ------------------------------------------------------------------ settings
@router.get("/settings")
def get_settings(_: dict = Depends(admin)):
    return settings_store.all_settings()


@router.put("/settings/{key}")
def put_setting(key: str, value: dict, _: dict = Depends(admin)):
    if key not in settings_store.defaults():
        raise HTTPException(404, "Unknown settings section")
    if key == "agent":
        v = value
        for k, lo, hi in (("max_steps", 10, 200), ("retry_limit", 0, 5), ("tool_timeout_seconds", 0.5, 60),
                          ("context_window_messages", 2, 50), ("temperature", 0, 2)):
            if k in v and not (lo <= float(v[k]) <= hi):
                raise HTTPException(422, f"{k} must be between {lo} and {hi}")
    if key == "leave_policy" and "leave_types" not in value:
        raise HTTPException(422, "leave_policy needs leave_types")
    if key == "failure_simulation":
        failures.reset_counters()
    return settings_store.put(key, value)


@router.post("/settings/reset-defaults")
def reset_defaults(_: dict = Depends(admin)):
    settings_store.reset()
    failures.reset_counters()
    return settings_store.all_settings()


@router.post("/settings/reset-database")
def reset_db(with_samples: bool = True, _: dict = Depends(admin)):
    from app.agent.runtime import reset_runtime
    from app.config import settings
    from app.db.seed import reset_database
    import os

    reset_database(with_samples=with_samples)
    rt = get_runtime()
    rt.close()
    try:
        if os.path.exists(settings.checkpoint_db_path):
            os.remove(settings.checkpoint_db_path)
    except OSError:
        pass
    reset_runtime()
    failures.reset_counters()
    return {"ok": True}


@router.post("/settings/load-test-data")
def load_test_data(_: dict = Depends(admin)):
    from app.db.seed import seed

    seed(with_samples=True)
    return {"ok": True}
