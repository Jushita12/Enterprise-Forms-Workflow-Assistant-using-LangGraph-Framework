import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addDays, weekday } from "../lib/dates.js";
import { clock } from "../lib/clock.js";
import { env } from "../config/env.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.resolve(here, "../config");

export function loadTemplateFiles(): unknown[] {
  const dir = path.join(configDir, "forms");
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

export function loadPolicyFile(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(configDir, "policies", name), "utf8"));
}

export const DEFAULT_SETTINGS = () => ({
  agent: {
    mode: env.agentMode,
    provider: env.llmProvider,
    model: env.llmModel,
    temperature: 0.2,
    maxSteps: 8,
    maxToolCallsPerRun: 14,
    retryLimit: 2,
    toolTimeoutMs: 5000,
    runTimeoutMs: 90000,
    contextMessages: 24,
  },
  simulation: {
    enabled: false,
    failureType: "timeout",
    probability: 1,
    target: "submission",
    slowResponseMs: 0,
    maxConsecutiveFailures: 1,
  },
  dev: { showTrace: true, showTokens: true, showTiming: true, detailedLogging: true },
  approvers: { it_security: "A9001", finance: "A9001", hr: "A9001" },
  leave_policy: loadPolicyFile("leave-policy.json"),
  holidays: loadPolicyFile("holidays.json"),
});

const EMPLOYEES = [
  {
    id: "E1001", name: "Aisha Rahman", department: "Engineering", job_title: "Software Engineer", manager_id: "M2001",
    email: "aisha.rahman@contoso-demo.com", phone: "+1 425 555 0101", role: "employee",
    permissions: ["forms.leave", "forms.it_access", "forms.business", "forms.expense"], approver_roles: [], extra: 0, status: "permanent", color: "#2563eb",
    balances: { annual: [18, 4], sick: [14, 1], emergency: [3, 0], parental: [60, 0] },
  },
  {
    id: "E1002", name: "Ben Carter", department: "Sales", job_title: "Account Executive", manager_id: "M2001",
    email: "ben.carter@contoso-demo.com", phone: "+1 425 555 0102", role: "employee",
    permissions: ["forms.leave", "forms.it_access", "forms.business", "forms.expense"], approver_roles: [], extra: 0, status: "permanent", color: "#0891b2",
    balances: { annual: [14, 12.5], sick: [14, 13], emergency: [3, 2], parental: [60, 0] },
  },
  {
    id: "E1003", name: "Chloe Tan", department: "Finance", job_title: "Financial Analyst (probation)", manager_id: "M2002",
    email: "chloe.tan@contoso-demo.com", phone: "+1 425 555 0103", role: "employee",
    permissions: ["forms.leave", "forms.it_access", "forms.business", "forms.expense"], approver_roles: [], extra: 1, status: "probation", color: "#7c3aed",
    balances: { annual: [10, 1], sick: [14, 0], emergency: [3, 0], parental: [60, 0] },
  },
  {
    id: "E1004", name: "Daniel Okafor", department: "Operations", job_title: "Contract Logistics Coordinator", manager_id: "M2002",
    email: "daniel.okafor@contoso-demo.com", phone: "+1 425 555 0104", role: "employee",
    permissions: ["forms.leave", "forms.business"], approver_roles: [], extra: 0, status: "contractor", color: "#d97706",
    balances: { annual: [12, 3], sick: [10, 2], emergency: [2, 0], parental: [0, 0] },
  },
  {
    id: "M2001", name: "Grace Lim", department: "Engineering", job_title: "Engineering Manager", manager_id: "A9001",
    email: "grace.lim@contoso-demo.com", phone: "+1 425 555 0201", role: "manager",
    permissions: ["forms.leave", "forms.it_access", "forms.business", "forms.expense", "approvals.decide"], approver_roles: ["manager"], extra: 0, status: "permanent", color: "#059669",
    balances: { annual: [22, 8], sick: [14, 0], emergency: [3, 0], parental: [60, 0] },
  },
  {
    id: "M2002", name: "Henry Park", department: "Finance", job_title: "Finance & Operations Manager", manager_id: "A9001",
    email: "henry.park@contoso-demo.com", phone: "+1 425 555 0202", role: "manager",
    permissions: ["forms.leave", "forms.it_access", "forms.business", "forms.expense", "approvals.decide"], approver_roles: ["manager"], extra: 0, status: "permanent", color: "#dc2626",
    balances: { annual: [22, 5], sick: [14, 2], emergency: [3, 0], parental: [60, 0] },
  },
  {
    id: "A9001", name: "Priya Nair", department: "People & IT Operations", job_title: "HR & IT Operations Administrator", manager_id: null,
    email: "priya.nair@contoso-demo.com", phone: "+1 425 555 0901", role: "admin",
    permissions: ["forms.leave", "forms.it_access", "forms.business", "forms.expense", "approvals.decide", "admin.settings", "admin.monitor", "admin.templates"],
    approver_roles: ["manager", "it_security", "finance", "hr"], extra: 0, status: "permanent", color: "#475569",
    balances: { annual: [25, 6], sick: [14, 1], emergency: [3, 0], parental: [60, 0] },
  },
];

/** Next weekday on or after date. */
function nextWeekday(d: string): string {
  let x = d;
  while (weekday(x) === 0 || weekday(x) === 6) x = addDays(x, 1);
  return x;
}

export function seedDatabase(db: Database.Database): void {
  const now = clock.nowIso();
  const today = clock.today();

  const insEmp = db.prepare(`INSERT INTO employees (id,name,department,job_title,manager_id,email,phone,role,permissions,approver_roles,requires_additional_approval,employment_status,avatar_color)
    VALUES (@id,@name,@department,@job_title,@manager_id,@email,@phone,@role,@permissions,@approver_roles,@extra,@status,@color)`);
  const insBal = db.prepare(`INSERT INTO leave_balances (employee_id, leave_type, entitled, used, pending) VALUES (?,?,?,?,0)`);
  for (const e of EMPLOYEES) {
    insEmp.run({ ...e, permissions: JSON.stringify(e.permissions), approver_roles: JSON.stringify(e.approver_roles) });
    for (const [type, [entitled, used]] of Object.entries(e.balances)) insBal.run(e.id, type, entitled, used);
  }

  const insTpl = db.prepare(`INSERT INTO form_templates (id,name,category,version,enabled,definition,updated_at) VALUES (?,?,?,?,1,?,?)`);
  for (const t of loadTemplateFiles() as Array<{ id: string; name: string; category: string; version: number }>) {
    insTpl.run(t.id, t.name, t.category, t.version ?? 1, JSON.stringify(t), now);
  }

  const insSet = db.prepare(`INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)`);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS())) insSet.run(k, JSON.stringify(v), now);

  // ---- Sample applications so dashboards are not empty ----
  const insApp = db.prepare(`INSERT INTO applications (id,reference,employee_id,form_id,form_name,status,approval_stage,data,idempotency_key,workflow_id,leave_type,start_date,end_date,days,submitted_at,created_at,updated_at)
    VALUES (@id,@reference,@employee_id,@form_id,@form_name,@status,@approval_stage,@data,@key,NULL,@leave_type,@start_date,@end_date,@days,@submitted_at,@created_at,@updated_at)`);
  const insAppr = db.prepare(`INSERT INTO approvals (id,application_id,step,approver_id,approver_role,reason,status,comment,requested_at,decided_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const insHist = db.prepare(`INSERT INTO application_history (application_id,event,actor_id,detail,at) VALUES (?,?,?,?,?)`);
  const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString();
  const year = today.slice(0, 4);

  type Sample = {
    id: string; ref: string; emp: string; form: string; formName: string; status: string; stage: string | null;
    data: Record<string, unknown>; leave?: [string, string, string, number]; ageDays: number;
    approvals?: Array<[string, string, string, string, string | null]>;
  };
  const s1 = nextWeekday(addDays(today, -40));
  const s2 = nextWeekday(addDays(today, 24));
  const s3 = nextWeekday(addDays(today, -15));
  const s4 = nextWeekday(addDays(today, 38));
  const samples: Sample[] = [
    { id: "app_seed_01", ref: `LV-${year}-000101`, emp: "E1001", form: "leave_application", formName: "HR Leave Application", status: "approved", stage: "Completed",
      data: { employee_id: "E1001", employee_name: "Aisha Rahman", leave_type: "annual", start_date: s1, end_date: addDays(s1, 1), number_of_days: 2, reason: "Family visit", contact_during_leave: "+1 425 555 0101" },
      leave: ["annual", s1, addDays(s1, 1), 2], ageDays: 50, approvals: [["M2001", "manager", "Leave request", "approved", "Enjoy the time off"]] },
    { id: "app_seed_02", ref: `ITA-${year}-000102`, emp: "E1001", form: "it_access_request", formName: "IT Access Request", status: "submitted", stage: "Provisioning",
      data: { employee_id: "E1001", employee_name: "Aisha Rahman", department: "Engineering", system: "jira", access_level: "standard", business_justification: "Sprint planning for the payments team", required_date: today, access_duration: "permanent" },
      ageDays: 6 },
    { id: "app_seed_03", ref: `LV-${year}-000103`, emp: "E1002", form: "leave_application", formName: "HR Leave Application", status: "pending_approval", stage: "Manager approval (Grace Lim)",
      data: { employee_id: "E1002", employee_name: "Ben Carter", leave_type: "unpaid", start_date: s2, end_date: addDays(s2, 1), number_of_days: 2, reason: "Moving house", contact_during_leave: "ben.carter@contoso-demo.com" },
      leave: ["unpaid", s2, addDays(s2, 1), 2], ageDays: 2, approvals: [["M2001", "manager", "Unpaid Leave always requires approval", "pending", null]] },
    { id: "app_seed_04", ref: `BR-${year}-000104`, emp: "E1003", form: "general_business_request", formName: "General Business Request", status: "rejected", stage: "Rejected by Henry Park",
      data: { request_title: "Second monitor", request_category: "procurement", description: "A second 27 inch monitor for spreadsheet work", business_justification: "Faster month-end reconciliation", priority: "medium", required_completion_date: s3, department: "Finance", estimated_cost: 320, vendor_name: "Dell" },
      ageDays: 20, approvals: [["M2002", "manager", "Purchases require manager approval", "rejected", "Please use the hot-desk monitors until Q1 budget opens"]] },
    { id: "app_seed_05", ref: `EXP-${year}-000105`, emp: "E1004", form: "expense_claim", formName: "Business Expense Claim", status: "approved", stage: "Completed",
      data: { employee_id: "E1004", expense_date: addDays(today, -12), expense_category: "travel", amount: 42.5, currency: "USD", description: "Taxi to the Kent warehouse audit" },
      ageDays: 11 },
    { id: "app_seed_06", ref: `LV-${year}-000106`, emp: "E1003", form: "leave_application", formName: "HR Leave Application", status: "pending_approval", stage: "Manager approval (Henry Park)",
      data: { employee_id: "E1003", employee_name: "Chloe Tan", leave_type: "annual", start_date: s4, end_date: s4, number_of_days: 1, reason: "Graduation ceremony", contact_during_leave: "+1 425 555 0103" },
      leave: ["annual", s4, s4, 1], ageDays: 1,
      approvals: [["M2002", "manager", "Employee on probation: all requests need manager approval", "pending", null], ["A9001", "hr", "Employee on probation: HR approval", "waiting", null]] },
  ];
  for (const s of samples) {
    const created = daysAgo(s.ageDays);
    insApp.run({
      id: s.id, reference: s.ref, employee_id: s.emp, form_id: s.form, form_name: s.formName, status: s.status, approval_stage: s.stage,
      data: JSON.stringify(s.data), key: `seed-${s.id}`, leave_type: s.leave?.[0] ?? null, start_date: s.leave?.[1] ?? null, end_date: s.leave?.[2] ?? null,
      days: s.leave?.[3] ?? null, submitted_at: created, created_at: created, updated_at: created,
    });
    insHist.run(s.id, "submitted", s.emp, "Submitted via assistant", created);
    s.approvals?.forEach(([approver, role, reason, status, comment], i) => {
      insAppr.run(`apr_${s.id}_${i}`, s.id, i + 1, approver, role, reason, status, comment, status === "waiting" ? null : created, ["approved", "rejected"].includes(status) ? daysAgo(s.ageDays - 1) : null);
      if (["approved", "rejected"].includes(status)) insHist.run(s.id, status, approver, comment, daysAgo(s.ageDays - 1));
    });
    if (s.leave && s.status === "pending_approval" && s.leave[0] !== "unpaid") {
      db.prepare("UPDATE leave_balances SET pending = pending + ? WHERE employee_id=? AND leave_type=?").run(s.leave[3], s.emp, s.leave[0]);
    }
  }
}
