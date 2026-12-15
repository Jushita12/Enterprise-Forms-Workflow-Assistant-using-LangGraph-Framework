# Enterprise Forms & Workflow Assistant

An internal company chatbot that helps employees fill in HR and business forms by talking to it. It is built with Python, FastAPI and LangGraph, with a React + TypeScript + Tailwind dashboard.

> Development / demo environment. Authentication is simulated with a test-account switcher and the company systems (HRIS, IT service desk, finance) are mock services. This is not production security.

## What it does

An employee types something like *"I want to apply for annual leave next Monday and Tuesday"*. The assistant:

1. works out which form is needed (leave, IT access, business request, expense claim, or any form added later),
2. loads the employee profile and the form template,
3. pulls every value it can out of the message and asks for whatever is missing, one question at a time,
4. validates the fields and applies the business rules (working days, public holidays, leave balance, overlapping leave, documents, approvals),
5. shows a structured preview that the employee can edit field by field,
6. waits for an explicit confirmation (a LangGraph interrupt) and only then submits through a governed backend tool,
7. returns a reference number, and if approval is needed, pauses an approval workflow until the manager decides.

Drafts are saved automatically, conversations survive server restarts, retries never create duplicate submissions, and every node and tool call is logged for the Workflow Monitor and the Execution Logs pages.

## Quick start (Windows, PowerShell)

Requirements: Python 3.11 or newer. Node.js 18+ is only needed if you want to rebuild the UI; a built copy is already in `frontend/dist`.

```powershell
cd enterprise-forms-assistant
powershell -ExecutionPolicy Bypass -File scripts\start.ps1
```

The script creates `.venv`, installs `backend/requirements.txt`, copies `.env.example` to `.env` and starts the server. Open **http://localhost:8000**. The API docs are at **http://localhost:8000/docs**.

Manual steps, if you prefer:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r backend\requirements.txt
copy .env.example .env
cd backend
python -m uvicorn app.main:app --port 8000
```

macOS / Linux: `./scripts/start.sh` does the same.

The SQLite database, checkpoints and uploads are created in `backend/data/` on first start, with sample employees and applications.

### Pinning the demo date

Sample data and the holiday calendar are relative to "today". To reproduce the exact behaviour of the tests (for example Christmas falling inside a leave request), set `APP_TODAY=2026-12-11` in `.env`.

## Using an LLM (optional)

Without an API key the app runs in **deterministic mode**: intent detection and field extraction use rules and a date parser, and everything else is the same. To use a model, put this in `.env`:

```
OPENAI_API_KEY=sk-...
LLM_MODEL=gpt-4o-mini
# optional, for any OpenAI-compatible server (Azure, OpenRouter, Ollama, vLLM, LM Studio)
OPENAI_BASE_URL=
```

Then turn off "Deterministic / mock mode" in **Settings**. The model only interprets messages (intent and field values, returned as structured output). Validation, policies, permissions, confirmation and submission stay in Python, and a model can never confirm a submission on its own. If a model call fails the turn falls back to the rules.

## Test accounts

Use the account menu in the top right to switch identity.

| Account | Who | Use it to see |
|---|---|---|
| E1001 Aisha Rahman | Employee A | normal employee, plenty of leave |
| E1002 Ben Carter | Employee B | only 1 annual leave day left |
| E1003 Chen Wei Ling | Employee C | on probation, every request needs approval |
| E1004 Dev Patel | Employee D | contractor, no access to IT access or business request forms |
| M2001 Daniel Lee | Approver | manager of Aisha and Dev |
| M2002 Sarah Tan | Approver | manager of Ben and Wei Ling |
| A9001 Priya Nair | Administrator | monitor, logs, settings, any approval |

## Things to try

1. As Aisha: *"I want to apply for annual leave next Monday and Tuesday because I'm moving house. You can reach me on 012-345 6789"*. One message, straight to the preview.
2. As Aisha, step by step: *"I want to apply for leave"*, then *"Annual leave"*, *"15 December to 17 December"*, and so on. Then *"change the end date to 18 December"* and watch the preview and approval requirement update.
3. As Ben: ask for 3 days of annual leave. The balance check blocks it; click "Switch to Unpaid Leave", submit, then switch to Sarah Tan and approve it on the **Approvals** page. Ben's conversation gets an approval update.
4. As Dev: *"I want to request access to a company system"*. The harness refuses because the template permission is missing.
5. As Aisha: *"I need administrator access to the AWS Production Console"*. Conditional questions appear (extra justification, expiry date for temporary access) and approval is required.
6. Start a form, close the tab, open a new conversation and say *"I started a leave application yesterday. Can I continue it?"*.
7. As Priya: **Settings → Backend simulation**, choose "Submission timeout after successful processing", max consecutive failures 0, enable it, then submit a form. The assistant reports a failure; disable the simulation and press **Retry submission**. You get the original reference and no duplicate.
8. As Priya: **Workflow Monitor** for the node-by-node sequence of any workflow, **Agent Execution Logs** for the full trace with filters.

## Running the tests

```powershell
powershell -ExecutionPolicy Bypass -File scripts\run_tests.ps1
# or: cd backend; ..\.venv\Scripts\python.exe -m pytest -v
```

40 tests run against throwaway databases in a temp folder, so your demo data is never touched. They cover all 30 scenarios in the requirements:

| # | Scenario | Test |
|---|---|---|
| 1-12 | functional (one message, many messages, missing info, date and type changes, day calculation, balance, overlap, IT access, business request, conditional questions, editing the preview) | `test_functional.py` |
| 13-17 | intent routing, multiple tools, pause for approval, resume after approval, rejection | `test_workflow.py` |
| 18-21 | data access, confirmation, tool permissions, other employees' applications | `test_security.py` |
| 22-27 | draft save/resume, restart recovery, timeout recovery, duplicate prevention, state preserved after failure | `test_recovery.py` |
| 28-30 | new template via configuration, rule change via configuration, existing flows unaffected | `test_extensibility.py` |
| extra | expense claim with receipt upload, LLM path with a stubbed model, API round trip, approval service outage and retry | `test_more_flows.py`, `test_recovery.py` |

## Development mode (hot reload)

```powershell
powershell -ExecutionPolicy Bypass -File scripts\dev.ps1
```

This runs uvicorn with `--reload` on port 8000 and the Vite dev server on http://localhost:5173 (which proxies `/api`). After UI changes, `cd frontend; npm run build` refreshes the copy served on port 8000.

## Project layout

```
backend/
  app/
    main.py                 FastAPI app, error mapping, serves the built UI
    config.py               environment configuration
    api/                    HTTP routes (core, applications/approvals/templates, admin)
    agent/                  LangGraph: state, nodes, conversation graph, approval graph, runtime, NLU, LLM
    harness/                tool registry, governed executor (permissions, confirmation, timeouts, retries, idempotency)
    tools/definitions.py    the 14 backend tools with typed input/output schemas
    services/               service interfaces, mock backend, failure simulator, holiday calendar
    forms/                  template schema, registry, generic form engine, leave rules, JSON templates
    policies/               leave policy and holiday calendar defaults (JSON)
    observability/audit.py  execution log writer with redaction
    db/                     SQLAlchemy models, session handling, seed data
  tests/                    pytest suite
frontend/                   React + TypeScript + Tailwind (built copy in dist/)
docs/ARCHITECTURE.md        design and data flow
docs/API.md                 endpoint reference
scripts/                    start, dev and test scripts
```

## Known limitations

- Authentication is a header set by the account switcher. Replace `app/api/deps.py` with real SSO before any real use.
- Deterministic mode understands common phrasings well (see the tests) but it is not a language model. Unusual wording may need a second message; LLM mode handles free-form text better.
- Approval updates reach an open chat by polling every 8 seconds, not by websockets.
- The mock backend lives in the same database as the app. `services/interfaces.py` defines the contract a real HRIS or ServiceNow adapter would implement.
- Streamlit was not needed because the React UI builds and runs in this environment.
