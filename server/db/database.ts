import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { seedDatabase } from "./seed.js";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  department TEXT NOT NULL,
  job_title TEXT NOT NULL,
  manager_id TEXT,
  email TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL DEFAULT 'employee',          -- employee | manager | admin
  permissions TEXT NOT NULL DEFAULT '[]',          -- JSON array
  approver_roles TEXT NOT NULL DEFAULT '[]',       -- JSON array e.g. ["it_security"]
  requires_additional_approval INTEGER NOT NULL DEFAULT 0,
  employment_status TEXT NOT NULL DEFAULT 'permanent',
  avatar_color TEXT
);

CREATE TABLE IF NOT EXISTS leave_balances (
  employee_id TEXT NOT NULL,
  leave_type TEXT NOT NULL,
  entitled REAL NOT NULL,
  used REAL NOT NULL DEFAULT 0,
  pending REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (employee_id, leave_type)
);

CREATE TABLE IF NOT EXISTS form_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  definition TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  title TEXT NOT NULL,
  active_workflow_id TEXT,
  agent_messages TEXT NOT NULL DEFAULT '[]',     -- Pi AgentMessage[] (transient model transcript)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,                            -- user | assistant | system | event
  content TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  client_message_id TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client ON messages(conversation_id, client_message_id) WHERE client_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  employee_id TEXT NOT NULL,
  form_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,                          -- active | paused | completed | failed | cancelled
  state TEXT NOT NULL,                           -- authoritative WorkflowState JSON
  application_id TEXT,
  metrics TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflows_emp ON workflows(employee_id);

CREATE TABLE IF NOT EXISTS workflow_stages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,                          -- completed | failed | active | skipped
  detail TEXT,
  error TEXT,
  at TEXT NOT NULL,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_stages_wf ON workflow_stages(workflow_id, id);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  employee_id TEXT NOT NULL,
  form_id TEXT NOT NULL,
  form_name TEXT NOT NULL,
  status TEXT NOT NULL,                          -- draft | awaiting_confirmation | submitted | pending_approval | approved | rejected | failed | cancelled
  approval_stage TEXT,
  data TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  workflow_id TEXT,
  leave_type TEXT,
  start_date TEXT,
  end_date TEXT,
  days REAL,
  submitted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_apps_emp ON applications(employee_id, status);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  approver_id TEXT NOT NULL,
  approver_role TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,                          -- waiting | pending | approved | rejected | info_requested
  comment TEXT,
  requested_at TEXT,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_app ON approvals(application_id, step);

CREATE TABLE IF NOT EXISTS application_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id TEXT NOT NULL,
  event TEXT NOT NULL,
  actor_id TEXT,
  detail TEXT,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  workflow_id TEXT,
  employee_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,                          -- running | completed | failed | aborted
  steps INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER
);

CREATE TABLE IF NOT EXISTS tool_executions (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  conversation_id TEXT,
  workflow_id TEXT,
  employee_id TEXT NOT NULL,
  tool_call_id TEXT,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL,                          -- success | error | blocked | timeout
  attempts INTEGER NOT NULL DEFAULT 1,
  input TEXT,
  output TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  duration_ms INTEGER
);

CREATE TABLE IF NOT EXISTS execution_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  run_id TEXT,
  conversation_id TEXT,
  workflow_id TEXT,
  employee_id TEXT,
  stage TEXT,
  event_type TEXT NOT NULL,
  tool_name TEXT,
  status TEXT NOT NULL DEFAULT 'info',
  duration_ms INTEGER,
  error TEXT,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_ts ON execution_logs(ts);
CREATE INDEX IF NOT EXISTS idx_logs_run ON execution_logs(run_id);
`;

let db: DB | undefined;

export function initDatabase(file: string, opts: { reset?: boolean } = {}): DB {
  if (db) db.close();
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    if (opts.reset) {
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    }
  }
  db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  const count = (db.prepare("SELECT COUNT(*) AS n FROM employees").get() as { n: number }).n;
  if (count === 0) seedDatabase(db);
  return db;
}

export function getDb(): DB {
  if (!db) throw new Error("Database not initialised");
  return db;
}

/** Wipe all data and reload the demo data set. */
export function resetDatabase(): void {
  const d = getDb();
  const tables = (d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  d.transaction(() => {
    for (const t of tables) d.prepare(`DELETE FROM ${t}`).run();
    seedDatabase(d);
  })();
}

export const json = {
  parse<T>(s: string | null | undefined, fallback: T): T {
    if (!s) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  },
};
