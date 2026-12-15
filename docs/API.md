# API reference

Base URL `http://localhost:8000`. Interactive docs with schemas: `/docs` (Swagger) and `/redoc`.

Every endpoint except `/api/health`, `/api/meta` and `/api/employees` needs the mock-auth header:

```
X-Employee-Id: E1001
```

Errors return `{"detail": "...", "code": "..."}` with 401 (no/unknown employee), 403 (permission), 404, 409 (workflow state), 422 (validation) or 503 (transient backend failure).

## System and profile

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | liveness |
| GET | `/api/meta` | mode (llm/deterministic), model, business date, dev flags |
| GET | `/api/employees` | test accounts for the switcher |
| GET | `/api/me` | profile, manager, leave balance |
| GET | `/api/leave/balance` | balances per leave type |
| GET | `/api/dashboard` | counts, recent activity, frequent forms, latest draft |

## Conversations (the assistant)

| Method | Path | Body |
|---|---|---|
| GET | `/api/conversations` | list (own only) |
| POST | `/api/conversations` | create |
| GET | `/api/conversations/{id}` | messages + current form state |
| POST | `/api/conversations/{id}/messages` | `{"text": "...", "attachment_id": null, "client_id": "optional-dedupe-id"}` |
| POST | `/api/conversations/{id}/actions` | `{"action": "confirm" \| "cancel" \| "save_draft" \| "edit" \| "attach" \| "start_form" \| "resume_draft", "field": "...", "value": ..., "form_id": "...", "application_id": "...", "attachment_id": "...", "client_id": "..."}` |
| POST | `/api/conversations/{id}/clear` | delete messages and the checkpoint thread |
| DELETE | `/api/conversations/{id}` | archive |

Turn response:

```json
{
  "message": {"id": 12, "role": "assistant", "content": "Here is your leave application for review ...",
              "meta": {"cards": [{"type": "form_preview", "rows": [...]}], "suggestions": ["Submit", "Save as draft", "Cancel"],
                       "trace": ["receive_input", "..."], "tool_calls": 7, "retries": 0, "duration_ms": 61.2,
                       "tokens": {"total_tokens": 0}, "workflow_id": "wf_..."}},
  "state": {"stage": "awaiting_confirmation", "form_id": "leave_application", "rows": [...],
            "missing_fields": [], "validation_errors": {}, "application_id": "app_...", "reference": null,
            "approval_required": false, "leave_days": 2, "paused_for_confirmation": true}
}
```

Example with curl:

```bash
C=$(curl -s -X POST -H "X-Employee-Id: E1001" localhost:8000/api/conversations | python -c "import sys,json;print(json.load(sys.stdin)['id'])")
curl -s -X POST -H "X-Employee-Id: E1001" -H "Content-Type: application/json" \
  -d '{"text":"annual leave 21 Dec to 22 Dec, reason: family visit, contact 0123456789"}' \
  localhost:8000/api/conversations/$C/messages
curl -s -X POST -H "X-Employee-Id: E1001" -H "Content-Type: application/json" \
  -d '{"action":"confirm"}' localhost:8000/api/conversations/$C/actions
```

## Attachments

| Method | Path | Notes |
|---|---|---|
| POST | `/api/attachments` | multipart `file`; pdf, png, jpg, doc(x), xlsx, txt, csv; max 10 MB |
| GET | `/api/attachments/{id}` | owner, approvers and admins only |

## Applications

| Method | Path | Notes |
|---|---|---|
| GET | `/api/applications` | own applications |
| GET | `/api/applications/{id}` | details, events, approvals (owner, assigned approver, admin) |
| POST | `/api/applications/{id}/cancel` | Draft, Awaiting Confirmation or Failed only |
| POST | `/api/applications/{id}/resume` | opens a new conversation with the draft restored |
| POST | `/api/applications/{id}/respond` | `{"text": "..."}` answer an approver's information request |

## Approvals

| Method | Path | Notes |
|---|---|---|
| GET | `/api/approvals` | pending and recent decisions for the approver (all for admin) |
| POST | `/api/approvals/{application_id}/decision` | `{"decision": "approve" \| "reject" \| "request_info", "comment": "..."}`; comment required for reject and request_info |

## Templates and tools

| Method | Path | Notes |
|---|---|---|
| GET | `/api/templates` | all templates with `accessible` flag |
| GET | `/api/templates/{id}` | one template |
| POST | `/api/templates` | admin; add or override a template (JSON body, see `forms/schema.py`) |
| GET | `/api/tools` | admin; tool registry with schemas, policies and live stats |

## Administration

| Method | Path | Notes |
|---|---|---|
| GET | `/api/workflows?status=&kind=&employee_id=` | workflow list and counts |
| GET | `/api/workflows/{id}` | events, node sequence, metrics |
| POST | `/api/workflows/{id}/retry` | resume a failed approval workflow |
| POST | `/api/workflows/{id}/cancel` | safe cancellation (owner or admin) |
| GET | `/api/logs?employee_id=&workflow_id=&conversation_id=&status=&tool=&event_type=&date_from=&date_to=&limit=&offset=` | execution log |
| GET | `/api/logs/trace?workflow_id=` | ordered trace |
| GET | `/api/metrics/summary` | success/failure %, averages, breakdowns |
| GET | `/api/metrics/export?format=csv\|json` | per-workflow metrics |
| GET | `/api/settings` | all settings sections |
| PUT | `/api/settings/{agent\|leave_policy\|holidays\|failure_simulation\|dev}` | replace one section |
| POST | `/api/settings/reset-defaults` | restore default settings |
| POST | `/api/settings/reset-database` | wipe and reseed demo data |
| POST | `/api/settings/load-test-data` | add test employees/sample data if missing |
