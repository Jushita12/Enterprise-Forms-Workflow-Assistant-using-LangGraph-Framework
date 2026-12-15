# Architecture

## Layers

```
React UI (frontend/)  --HTTP JSON, X-Employee-Id-->  FastAPI routes (app/api)
                                                      |
                                           Agent runtime (app/agent/runtime.py)
                         one checkpointed LangGraph thread per conversation,
                         one per approval; per-conversation lock; client message ids
                                                      |
                     Conversation graph (app/agent/graph.py, nodes.py)
                     Approval graph (app/agent/approval.py)
                                                      |
                     Harness (app/harness): registry + governed executor
                                                      |
                     Tools (app/tools/definitions.py), typed schemas
                                                      |
                     Service interfaces (app/services/interfaces.py)
                     Mock backend (app/services/mock_backend.py) + failure simulator
                                                      |
                     SQLAlchemy models (app/db) on SQLite  |  LangGraph SqliteSaver checkpoints
```

Business logic sits in Python modules that read configuration: the form engine (`forms/engine.py`), the leave rules (`forms/leave_rules.py`, `services/mock_backend.py::check_policy`), the templates (`forms/templates/*.json`) and the policy/holiday settings. None of it is in a prompt.

## Conversation graph

```mermaid
flowchart TD
    START --> receive_input --> load_employee_context
    load_employee_context -->|ok| classify_intent
    load_employee_context -->|error| handle_error
    classify_intent -->|start / resume / cancel / save| select_workflow
    classify_intent -->|answer or edit| load_template
    classify_intent -->|balance / status / list| backend_info
    classify_intent -->|confirm| confirmation_gate
    classify_intent -->|greeting / help| respond
    select_workflow --> load_template
    select_workflow --> respond
    load_template --> extract_slots --> validate_fields --> check_business_rules
    check_business_rules -->|tool failed| handle_error
    check_business_rules --> detect_missing
    detect_missing -->|missing or invalid| ask_followup --> respond
    detect_missing -->|complete| generate_preview --> respond
    respond -->|preview shown| human_confirmation
    human_confirmation -.interrupt, resumed by the next user input.-> receive_input
    respond -->|otherwise| END
    confirmation_gate -->|confirmed| submit
    confirmation_gate -->|not allowed| respond
    submit -->|needs approval| request_approval --> respond
    submit -->|ok| respond
    submit -->|failed| handle_error --> respond
    backend_info --> respond
```

Node to requirement mapping: intent classification (`classify_intent`), employee context (`load_employee_context`), workflow selection (`select_workflow`), template retrieval (`load_template`), slot extraction (`extract_slots`), missing fields (`detect_missing`), follow-up questions (`ask_followup`), field validation (`validate_fields`), business rules (`check_business_rules`), backend retrieval (`backend_info`), preview (`generate_preview`), human confirmation (`human_confirmation` + `confirmation_gate`), submission (`submit`), error handling (`handle_error`), response generation (`respond`).

### Human-in-the-loop

After a preview, `respond` routes to `human_confirmation`, which calls LangGraph `interrupt()`. The run stops and the checkpoint is saved. Whatever the employee does next (types, edits a field, presses Submit, Save draft or Cancel) is sent as `Command(resume=...)`, and the node returns `Command(goto="receive_input")` so the input goes through the normal pipeline. Only `confirmation_gate` can move the stage to `confirmed`, and it only does so from `awaiting_confirmation` (or `failed_submission` for a retry). If the LLM thinks the user confirmed but the rule-based check disagrees, the LLM is overruled.

### Approval graph

```
request_manager_approval (RetryPolicy, idempotent tool) -> await_approver_decision (interrupt)
  -> apply_decision -> finalize_approval -> END
                    -> await_approver_decision   (request_info / info_provided loop)
```

Each approval runs on its own checkpoint thread `approval:<application_id>`, so it can wait for days and survive restarts. The approver's decision resumes it with `Command(resume={"action": ..., "actor_id": ..., "comment": ...})`. `apply_decision` checks the application's current status first, so a repeated resume never applies a decision twice. If the approval service is down, the node retries (graph RetryPolicy plus harness retries), then the workflow is marked failed while the submission itself stays intact. An administrator can resume it from the Workflow Monitor, which re-invokes the graph from the failed node.

## State

`AgentState` (app/agent/state.py) holds the conversation id, employee id and profile, current workflow id, form id and template, application (draft) id, collected fields, computed values (leave days, balance, approval reasons), missing fields, pending question, validation errors, stage, confirmation status, submission status, pending approval flag, reference number, idempotency key, last tool and per-turn response parts. It is persisted by `SqliteSaver` after every node.

The structured form state is never summarised away. The LLM receives a compact context (`agent/context.py`): the current message, the last N messages (configurable), the employee summary, the full current form state, the template's field list and a policy summary.

## Harness

`harness/executor.py::execute_tool` is the only way the agent touches the backend. In order, it:

1. rejects unknown or disabled tools,
2. counts the call against the per-turn budget (max execution steps),
3. validates the input with the tool's Pydantic model,
4. checks the permission (`forms.leave`, `forms.it_access`, ...),
5. checks ownership: the `employee_id` in the input must be the caller unless the caller has an allowed role,
6. checks the workflow stage (`submit_*` only in `confirmed`),
7. checks explicit confirmation for sensitive tools,
8. runs custom preconditions,
9. returns the stored result if a side-effecting tool already ran with the same idempotency key,
10. runs the tool in a thread with a timeout, retries transient errors with backoff up to the retry limit, and never retries validation or permission errors,
11. validates the output schema (an invalid backend response counts as a transient error),
12. logs attempt, retry, success, error, blocked and deduplicated events with redacted payloads.

The submission tools also re-run every validation and leave rule on the server and take identity fields from the profile, so a manipulated state cannot submit an invalid form or a form for another employee.

## Duplicate prevention

- `confirmation_gate` creates the idempotency key once and stores it in the checkpoint before `submit` runs.
- `ToolInvocation` stores successful side-effecting calls by key.
- `applications.idempotency_key` is unique, and the service returns the existing record for a known key.
- The runtime serialises turns per conversation with a lock and returns the stored reply for a repeated `client_id`.

So a "timeout after the backend already succeeded" ends in exactly one application, whether the harness retry or the employee's manual retry gets there first (tests 26 and 26b).

## Persistence

| Data | Where |
|---|---|
| conversations, messages, applications, events, approvals, workflows, execution logs, tool invocations, settings, custom templates, attachments metadata | SQLAlchemy models in `backend/data/app.db` |
| graph checkpoints (conversation and approval threads) | LangGraph `SqliteSaver` in `backend/data/checkpoints.db` |
| uploaded files | `backend/data/uploads/` |

Moving to PostgreSQL: set `DATABASE_URL=postgresql+psycopg://...` and install `psycopg[binary]`. For checkpoints, swap `SqliteSaver` for `langgraph-checkpoint-postgres`'s `PostgresSaver` in `AgentRuntime.__init__`.

## Extending

Add a form: write a JSON template (fields, types, `required_if` conditions, validation, approval rules, permission, submission destination) into `app/forms/templates/` or POST it to `/api/templates`. The agent, preview, validation, drafts, approvals and submission work without code changes (test 28).

Change a rule: edit the leave policy, holiday calendar or template through Settings or the API (test 29).

Connect real systems: implement the protocols in `services/interfaces.py` and return that object from `get_backend()`. Tools and graphs stay the same.

## Observability

Every node writes a `node` event with duration; tools write attempt/success/error/retry/blocked events; the runtime writes user messages, responses, intent decisions, validation results, previews, confirmations, submissions and approval decisions. Personal data (emails, phone numbers, contact fields) is masked before storage. Hidden model reasoning is never recorded: only observable events, structured outputs and metadata. Workflow metrics (turns, node executions, tool calls, retries, validation errors, clarification turns, tokens, response times, submission and recovery status) are kept on each workflow row and exported as CSV or JSON from `/api/metrics/export`.
