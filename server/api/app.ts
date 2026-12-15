import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AppError, permissionError, toAppError } from "../lib/errors.js";
import { getDb, json, resetDatabase } from "../db/database.js";
import { employeeService, type Employee } from "../services/employees.js";
import { templateService } from "../services/templates.js";
import { conversationService } from "../services/conversations.js";
import { applicationService, approvalService } from "../services/applications.js";
import { attachmentService } from "../services/attachments.js";
import { FAILURE_TYPES, SIM_TARGETS, settingsService, type SettingsKey } from "../services/settings.js";
import { resetSimulationCounters } from "../services/simulation.js";
import { chatService, workflowView } from "../harness/chat.js";
import { agentRuntime } from "../agent/runtime.js";
import { workflowEngine } from "../workflow/engine.js";
import { allWorkflowMetrics, computeWorkflowMetrics, metricsSummary } from "../workflow/metrics.js";
import { statusForStage, type WorkflowState } from "../workflow/state.js";
import { TOOLS } from "../tools/definitions.js";
import { listRules } from "../forms/rules/index.js";
import { clock } from "../lib/clock.js";

declare module "fastify" {
  interface FastifyRequest {
    employee: Employee;
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));

function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new AppError("validation", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

function requirePerm(req: FastifyRequest, perm: string) {
  if (!req.employee.permissions.includes(perm)) throw permissionError("You need administrator access for this page.");
}

function publicEmployee(e: Employee) {
  return { id: e.id, name: e.name, department: e.department, jobTitle: e.jobTitle, role: e.role, avatarColor: e.avatarColor, managerName: e.managerName, employmentStatus: e.employmentStatus };
}

export async function buildApp(opts: { logger?: boolean; serveWeb?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 8 * 1024 * 1024 });

  app.setErrorHandler((err: unknown, _req, reply) => {
    const fe = err as { validation?: unknown; statusCode?: number; message?: string };
    if (fe.validation) return reply.status(400).send({ error: { kind: "validation", message: fe.message } });
    if (fe.statusCode && fe.statusCode < 500 && !(err instanceof AppError)) return reply.status(fe.statusCode).send({ error: { kind: "request", message: fe.message } });
    const e = toAppError(err);
    if (e.kind === "internal") console.error(err);
    return reply.status(e.httpStatus).send({ error: { kind: e.kind, message: e.message } });
  });

  // Simulated identity: the demo UI sends the selected employee in a header. Every handler
  // still checks permissions on the server. This is NOT production authentication.
  app.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.url.startsWith("/api/") || req.url.startsWith("/api/health") || req.url.startsWith("/api/employees") || req.url.startsWith("/api/system")) return;
    const id = req.headers["x-employee-id"];
    const e = typeof id === "string" ? employeeService.find(id) : undefined;
    if (!e) return reply.status(401).send({ error: { kind: "auth", message: "Select a demo employee (x-employee-id header missing or unknown)." } });
    req.employee = e;
  });

  // ------------------------------------------------------------------ system & identity
  app.get("/api/health", async () => ({ ok: true, time: clock.nowIso() }));
  app.get("/api/system", async () => ({ model: agentRuntime.modelInfo(), today: clock.today(), environment: "development-demo", dev: settingsService.get("dev") }));
  app.get("/api/employees", async () => employeeService.list().map(publicEmployee));

  app.get("/api/me", async (req) => {
    const e = req.employee;
    const forms = templateService.list().map(({ template: t }) => ({ id: t.id, name: t.name, category: t.category, description: t.description, icon: t.icon, allowed: e.permissions.includes(t.permission) }));
    return { ...e, balances: employeeService.balancesSync(e.id), forms, isApprover: e.permissions.includes("approvals.decide"), isAdmin: e.permissions.includes("admin.settings") };
  });

  app.get("/api/dashboard", async (req) => {
    const e = req.employee;
    const apps = applicationService.listForEmployee(e.id);
    const count = (s: string[]) => apps.filter((a) => s.includes(a.status)).length;
    const recent = getDb()
      .prepare(`SELECT h.event, h.detail, h.at, a.reference, a.form_name, a.id app_id, x.name actor FROM application_history h JOIN applications a ON a.id=h.application_id
        LEFT JOIN employees x ON x.id=h.actor_id WHERE a.employee_id=? ORDER BY h.id DESC LIMIT 10`)
      .all(e.id);
    const freq = getDb().prepare("SELECT form_id, form_name, COUNT(*) n FROM applications WHERE employee_id=? AND status != 'cancelled' GROUP BY form_id ORDER BY n DESC").all(e.id);
    const pendingForMe = e.permissions.includes("approvals.decide") ? approvalService.listForApprover(e.id, "pending").length : 0;
    return {
      stats: {
        total: apps.filter((a) => a.status !== "cancelled").length,
        drafts: count(["draft", "awaiting_confirmation"]),
        pending: count(["pending_approval"]),
        approved: count(["approved"]),
        rejected: count(["rejected"]),
        submitted: count(["submitted"]),
      },
      drafts: apps.filter((a) => ["draft", "awaiting_confirmation", "failed"].includes(a.status) && a.workflowId).slice(0, 5),
      recent,
      frequentForms: freq,
      pendingForMe,
      balances: employeeService.balancesSync(e.id),
    };
  });

  // ------------------------------------------------------------------ templates
  app.get("/api/forms", async (req) =>
    templateService.list().map(({ template, updatedAt }) => ({ ...template, updatedAt, allowed: req.employee.permissions.includes(template.permission) })),
  );
  app.get("/api/admin/forms", async (req) => {
    requirePerm(req, "admin.templates");
    return { templates: templateService.list({ includeDisabled: true }), rules: listRules() };
  });
  app.post("/api/admin/forms", async (req) => {
    requirePerm(req, "admin.templates");
    return templateService.upsert(req.body);
  });
  app.patch("/api/admin/forms/:id/enabled", async (req) => {
    requirePerm(req, "admin.templates");
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
    templateService.setEnabled((req.params as { id: string }).id, enabled);
    return { ok: true };
  });

  // ------------------------------------------------------------------ conversations & chat
  app.get("/api/conversations", async (req) => conversationService.list(req.employee.id));
  app.post("/api/conversations", async (req) => {
    const { title } = parse(z.object({ title: z.string().max(80).optional() }), req.body);
    return conversationService.create(req.employee.id, title);
  });
  app.get("/api/conversations/:id", async (req) => {
    const c = conversationService.get(req.employee.id, (req.params as { id: string }).id);
    return { conversation: c, messages: conversationService.messages(c.id), workflow: workflowView(c.id) };
  });
  app.delete("/api/conversations/:id", async (req) => {
    const c = conversationService.get(req.employee.id, (req.params as { id: string }).id);
    conversationService.archive(c.id);
    agentRuntime.drop(c.id);
    return { ok: true };
  });
  app.post("/api/conversations/:id/clear", async (req) => {
    const c = conversationService.get(req.employee.id, (req.params as { id: string }).id);
    conversationService.clear(c.id);
    agentRuntime.drop(c.id);
    return { ok: true, workflow: workflowView(c.id) };
  });
  app.post("/api/conversations/:id/messages", async (req) => {
    const body = parse(z.object({ text: z.string().max(4000).default(""), clientMessageId: z.string().max(80).optional(), attachmentIds: z.array(z.string()).max(5).optional() }), req.body);
    return chatService.sendMessage(req.employee, (req.params as { id: string }).id, body);
  });
  app.post("/api/conversations/:id/confirm", async (req) => {
    const { fingerprint } = parse(z.object({ fingerprint: z.string().nullable().optional() }), req.body);
    return chatService.confirmAndSubmit(req.employee, (req.params as { id: string }).id, fingerprint ?? null);
  });
  app.post("/api/conversations/:id/actions/:action", async (req) => {
    const { id, action } = req.params as { id: string; action: string };
    const map = { save_draft: "save_draft", cancel: "cancel_workflow", request_approval: "request_manager_approval" } as const;
    const tool = map[action as keyof typeof map];
    if (!tool) throw new AppError("validation", `Unknown action ${action}`);
    return chatService.uiTool(req.employee, id, tool);
  });

  // ------------------------------------------------------------------ workflows (employee)
  app.get("/api/workflows/:id", async (req) => workflowEngine.view(workflowEngine.loadForEmployee(req.employee, (req.params as { id: string }).id)));
  app.patch("/api/workflows/:id/fields", async (req) => {
    const { fields } = parse(z.object({ fields: z.record(z.string(), z.unknown()) }), req.body);
    return chatService.editFields(req.employee, (req.params as { id: string }).id, fields);
  });

  // ------------------------------------------------------------------ attachments
  app.post("/api/attachments", async (req) => {
    const b = parse(z.object({ filename: z.string().min(1).max(200), mimeType: z.string(), data: z.string().min(1) }), req.body);
    return attachmentService.save(req.employee.id, b.filename, b.mimeType, b.data);
  });
  app.get("/api/attachments/:id", async (req, reply) => {
    const a = attachmentService.get((req.params as { id: string }).id);
    if (a.employeeId !== req.employee.id && !req.employee.permissions.includes("approvals.decide")) throw permissionError("Not your attachment.");
    reply.header("content-type", a.mimeType).header("content-disposition", `inline; filename="${a.filename}"`);
    return reply.send(fs.createReadStream(a.path));
  });

  // ------------------------------------------------------------------ applications
  app.get("/api/applications", async (req) => applicationService.listForEmployee(req.employee.id));
  app.get("/api/applications/:id", async (req) => {
    const a = applicationService.getForRequester(req.employee, (req.params as { id: string }).id);
    const employee = employeeService.find(a.employeeId);
    return { application: a, employee: employee ? publicEmployee(employee) : null, approvals: applicationService.approvals(a.id), history: applicationService.history(a.id) };
  });
  app.post("/api/applications/:id/cancel", async (req) => {
    const { reason } = parse(z.object({ reason: z.string().max(300).optional() }), req.body);
    const a = applicationService.getForRequester(req.employee, (req.params as { id: string }).id);
    if (a.workflowId) {
      try {
        const s = workflowEngine.load(a.workflowId);
        if (["draft", "awaiting_confirmation", "failed"].includes(a.status)) {
          workflowEngine.cancel(req.employee, s, reason ?? "Cancelled from My Applications");
          return applicationService.get(a.id);
        }
      } catch (e) {
        if (!(e instanceof AppError) || e.kind !== "not_found") throw e;
      }
    }
    return applicationService.cancel(req.employee, a.id, reason);
  });
  app.post("/api/applications/:id/resume", async (req) => {
    const { conversationId } = parse(z.object({ conversationId: z.string().optional() }), req.body);
    return chatService.resumeDraft(req.employee, (req.params as { id: string }).id, conversationId);
  });
  app.post("/api/applications/:id/respond", async (req) => {
    const { information } = parse(z.object({ information: z.string().min(3).max(2000) }), req.body);
    return approvalService.respondToInfoRequest(req.employee, (req.params as { id: string }).id, information);
  });

  // ------------------------------------------------------------------ approvals (approver UI)
  app.get("/api/approvals", async (req) => {
    requirePerm(req, "approvals.decide");
    return approvalService.listForApprover(req.employee.id).map(({ approval, application }) => ({
      approval, application, employee: publicEmployee(employeeService.get(application.employeeId)), history: applicationService.history(application.id), chain: applicationService.approvals(application.id),
    }));
  });
  app.post("/api/approvals/:id/decision", async (req) => {
    requirePerm(req, "approvals.decide");
    const b = parse(z.object({ decision: z.enum(["approve", "reject", "request_info"]), comment: z.string().max(1000).optional() }), req.body);
    return approvalService.decide(req.employee, (req.params as { id: string }).id, b.decision, b.comment);
  });

  // ------------------------------------------------------------------ admin: monitor, logs, metrics
  app.get("/api/admin/workflows", async (req) => {
    requirePerm(req, "admin.monitor");
    const rows = getDb().prepare("SELECT w.*, e.name employee_name FROM workflows w LEFT JOIN employees e ON e.id=w.employee_id ORDER BY w.updated_at DESC LIMIT 300").all() as any[];
    return rows.map((r) => {
      const s = json.parse<WorkflowState>(r.state, null as never);
      const m = computeWorkflowMetrics(s);
      return { id: r.id, conversationId: r.conversation_id, employeeId: r.employee_id, employeeName: r.employee_name, formId: r.form_id, formName: s.formName, stage: r.stage, status: statusForStage(s.stage), reference: s.reference, createdAt: r.created_at, updatedAt: r.updated_at, metrics: m, lastError: s.submission.lastError ?? s.approval.requestError ?? null };
    });
  });
  app.get("/api/admin/workflows/:id", async (req) => {
    requirePerm(req, "admin.monitor");
    const id = (req.params as { id: string }).id;
    const s = workflowEngine.load(id);
    const db = getDb();
    return {
      state: s,
      view: workflowEngine.view(s),
      metrics: computeWorkflowMetrics(s),
      stages: db.prepare("SELECT * FROM workflow_stages WHERE workflow_id=? ORDER BY id").all(id),
      runs: db.prepare("SELECT * FROM agent_runs WHERE workflow_id=? ORDER BY started_at").all(id),
      tools: db.prepare("SELECT * FROM tool_executions WHERE workflow_id=? ORDER BY started_at").all(id),
    };
  });
  app.post("/api/admin/workflows/:id/retry", async (req) => {
    requirePerm(req, "admin.monitor");
    const s = workflowEngine.load((req.params as { id: string }).id);
    if (s.stage !== "pending_approval" || s.approval.requested) throw new AppError("conflict", "Only a failed approval request can be retried by an administrator.");
    const owner = employeeService.get(s.employeeId);
    await workflowEngine.requestApprovals(owner, s);
    return workflowEngine.view(workflowEngine.load(s.workflowId));
  });
  app.get("/api/admin/logs", async (req) => {
    requirePerm(req, "admin.monitor");
    const q = parse(
      z.object({
        from: z.string().optional(), to: z.string().optional(), employeeId: z.string().optional(), workflowId: z.string().optional(), conversationId: z.string().optional(),
        runId: z.string().optional(), status: z.string().optional(), tool: z.string().optional(), eventType: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(1000).default(200), offset: z.coerce.number().int().min(0).default(0),
      }),
      req.query,
    );
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, v: unknown) => { where.push(sql); args.push(v); };
    if (q.from) add("ts >= ?", q.from);
    if (q.to) add("ts <= ?", q.to.length === 10 ? q.to + "T23:59:59.999Z" : q.to);
    if (q.employeeId) add("employee_id = ?", q.employeeId);
    if (q.workflowId) add("workflow_id = ?", q.workflowId);
    if (q.conversationId) add("conversation_id = ?", q.conversationId);
    if (q.runId) add("run_id = ?", q.runId);
    if (q.status) add("status = ?", q.status);
    if (q.tool) add("tool_name = ?", q.tool);
    if (q.eventType) add("event_type = ?", q.eventType);
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = getDb().prepare(`SELECT * FROM execution_logs ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, q.limit, q.offset) as any[];
    const total = (getDb().prepare(`SELECT COUNT(*) n FROM execution_logs ${w}`).get(...args) as any).n;
    const facets = {
      eventTypes: (getDb().prepare("SELECT DISTINCT event_type v FROM execution_logs ORDER BY v").all() as any[]).map((r) => r.v),
      tools: TOOLS.map((t) => t.name),
      statuses: ["info", "started", "success", "warning", "error", "blocked"],
    };
    return { total, rows: rows.map((r) => ({ ...r, data: json.parse(r.data, null) })), facets };
  });
  app.get("/api/admin/runs/:id", async (req) => {
    requirePerm(req, "admin.monitor");
    const id = (req.params as { id: string }).id;
    const db = getDb();
    return {
      run: db.prepare("SELECT * FROM agent_runs WHERE id=?").get(id),
      events: (db.prepare("SELECT * FROM execution_logs WHERE run_id=? ORDER BY id").all(id) as any[]).map((r) => ({ ...r, data: json.parse(r.data, null) })),
      tools: db.prepare("SELECT * FROM tool_executions WHERE run_id=? ORDER BY started_at").all(id),
    };
  });
  app.get("/api/admin/metrics", async (req) => {
    requirePerm(req, "admin.monitor");
    return metricsSummary();
  });
  app.get("/api/admin/metrics/export", async (req, reply) => {
    requirePerm(req, "admin.monitor");
    const { format } = parse(z.object({ format: z.enum(["json", "csv"]).default("json") }), req.query);
    const rows = allWorkflowMetrics();
    if (format === "json") return reply.header("content-disposition", "attachment; filename=workflow-metrics.json").send(rows);
    const cols = Object.keys(rows[0] ?? { workflowId: "" }) as Array<keyof (typeof rows)[number]>;
    const esc = (v: unknown) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
    return reply.header("content-type", "text/csv").header("content-disposition", "attachment; filename=workflow-metrics.csv").send(csv);
  });

  // ------------------------------------------------------------------ admin: settings
  app.get("/api/admin/settings", async (req) => {
    requirePerm(req, "admin.settings");
    return { settings: settingsService.all(), model: agentRuntime.modelInfo(), failureTypes: FAILURE_TYPES, simulationTargets: SIM_TARGETS };
  });
  app.put("/api/admin/settings/:group", async (req) => {
    requirePerm(req, "admin.settings");
    const group = (req.params as { group: string }).group as SettingsKey;
    const value = settingsService.update(group, req.body);
    if (group === "simulation") resetSimulationCounters();
    return { value, model: agentRuntime.modelInfo() };
  });
  app.post("/api/admin/reset-db", async (req) => {
    requirePerm(req, "admin.settings");
    resetDatabase();
    resetSimulationCounters();
    return { ok: true };
  });

  // ------------------------------------------------------------------ web UI
  const webDir = path.resolve(here, "../../dist/web");
  if (opts.serveWeb !== false && fs.existsSync(webDir)) {
    await app.register(fastifyStatic, { root: webDir, prefix: "/" });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: { kind: "not_found", message: "Not found" } });
      return reply.sendFile("index.html");
    });
  }
  return app;
}
