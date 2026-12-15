import { z } from "zod";
import { defineTool, type ToolContext, type ToolDefinition } from "../harness/types.js";
import { employeeService } from "../services/employees.js";
import { templateService } from "../services/templates.js";
import { calculateLeaveDays } from "../services/calendar.js";
import { settingsService } from "../services/settings.js";
import { applicationService, approvalService, labelRole, type Application } from "../services/applications.js";
import { workflowEngine } from "../workflow/engine.js";
import { fieldSpecs } from "../forms/specs.js";
import { PRE_SUBMISSION, type WorkflowState } from "../workflow/state.js";
import { clock } from "../lib/clock.js";
import { formatDate, isISODate } from "../lib/dates.js";
import { conflict, permissionError, validationError } from "../lib/errors.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

function wf(ctx: ToolContext): WorkflowState {
  const s = ctx.getWorkflow();
  if (!s) throw conflict("There is no form in progress in this conversation. Start one with start_workflow.");
  return s;
}

function appSummary(a: Application) {
  return {
    reference: a.reference, application_id: a.id, form: a.formName, status: a.status, approval_stage: a.approvalStage ?? undefined,
    submitted_at: a.submittedAt, updated_at: a.updatedAt,
    ...(a.leaveType ? { leave_type: a.leaveType, start_date: a.startDate, end_date: a.endDate, days: a.days } : {}),
  };
}

function selfOnly(field: "employee_id") {
  return (ctx: ToolContext, args: Record<string, unknown>) => {
    const target = args[field];
    if (target && target !== ctx.employee.id && ctx.employee.role !== "admin") {
      throw permissionError(`You can only access your own information (${ctx.employee.id}).`);
    }
  };
}

export const TOOLS: ToolDefinition[] = [
  defineTool({
    name: "list_form_templates",
    label: "List forms",
    description: "List the forms this employee can use, with their ids and descriptions.",
    input: z.object({}),
    handler: async (ctx) => {
      const forms = templateService.list().map(({ template: t }) => ({
        form_id: t.id, name: t.name, category: t.category, description: t.description, allowed: ctx.employee.permissions.includes(t.permission),
      }));
      return { summary: `${forms.filter((f) => f.allowed).length} form(s) available.`, data: { forms } };
    },
  }),
  defineTool({
    name: "get_form_template",
    label: "Get form template",
    description: "Get the fields, field types, options and conditional rules of a form template.",
    input: z.object({ form_id: z.string() }),
    authorize: (ctx, a) => {
      const t = templateService.get(a.form_id);
      if (!ctx.employee.permissions.includes(t.permission)) throw permissionError(`You don't have access to the ${t.name} form.`);
    },
    handler: async (_ctx, a) => {
      const t = templateService.get(a.form_id);
      return { summary: `${t.name}: ${t.fields.length} fields.`, data: { form_id: t.id, name: t.name, fields: fieldSpecs(t.id), approval_rules: t.approvalRules.map((r) => r.reason) } };
    },
  }),
  defineTool({
    name: "start_workflow",
    label: "Start form",
    description: "Start (or continue) filling in a form in this conversation. Call this as soon as you know which form the employee needs.",
    input: z.object({ form_id: z.string().describe("Form template id, e.g. leave_application") }),
    mutating: true,
    handler: async (ctx, a) => {
      const state = workflowEngine.start(ctx.employee, ctx.conversationId, a.form_id, { runId: ctx.runId });
      return { summary: `Started ${state.formName}.`, data: { workflow: workflowEngine.snapshot(state), field_specs: fieldSpecs(state.formId) } };
    },
  }),
  defineTool({
    name: "update_form_fields",
    label: "Update form fields",
    description:
      "Record values the employee gave for the active form. Use exact field keys. Dates as YYYY-MM-DD. Later values replace earlier ones. " +
      "Returns the updated workflow state, including rejected values, validation errors and the next question to ask.",
    input: z.object({
      fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())])).describe("Map of field key to value"),
    }),
    requires: { activeWorkflow: true },
    mutating: true,
    handler: async (ctx, a) => {
      const r = workflowEngine.update(ctx.employee, wf(ctx), a.fields, "user", { runId: ctx.runId });
      return {
        summary: `Changed: ${r.changed.join(", ") || "nothing"}.${r.rejected.length ? ` Rejected: ${r.rejected.map((x) => `${x.field} (${x.message})`).join("; ")}` : ""}`,
        data: { changed: r.changed, rejected: r.rejected, workflow: workflowEngine.snapshot(r.state) },
      };
    },
  }),
  defineTool({
    name: "get_employee_profile",
    label: "Get employee profile",
    description: "Get the employee profile (department, manager, job title). Defaults to the current employee.",
    input: z.object({ employee_id: z.string().optional() }),
    authorize: selfOnly("employee_id"),
    handler: async (ctx, a) => {
      const p = await employeeService.getProfile(ctx.employee, a.employee_id ?? ctx.employee.id);
      return {
        summary: `${p.name}, ${p.jobTitle}, ${p.department}. Manager: ${p.managerName ?? "none"}.`,
        data: { employee_id: p.id, name: p.name, department: p.department, job_title: p.jobTitle, manager: p.managerName ?? undefined, email: p.email, employment_status: p.employmentStatus },
      };
    },
  }),
  defineTool({
    name: "get_leave_balance",
    label: "Get leave balance",
    description: "Get leave balances (entitled, used, pending, available days). Defaults to the current employee.",
    input: z.object({ employee_id: z.string().optional(), leave_type: z.string().optional() }),
    permission: "forms.leave",
    authorize: selfOnly("employee_id"),
    handler: async (ctx, a) => {
      const all = await employeeService.getLeaveBalance(ctx.employee, a.employee_id ?? ctx.employee.id);
      if (!Array.isArray(all)) throw validationError("Leave service returned an unexpected response.");
      const policy = settingsService.get("leave_policy");
      const list = all
        .filter((b) => !a.leave_type || b.leaveType === a.leave_type)
        .map((b) => ({ leave_type: b.leaveType, label: policy.types[b.leaveType]?.label ?? b.leaveType, entitled: b.entitled, used: b.used, pending: b.pending, available: b.available }));
      return { summary: list.map((b) => `${b.label}: ${b.available} available`).join("; "), data: { balances: list } };
    },
  }),
  defineTool({
    name: "check_leave_policy",
    label: "Check leave policy",
    description: "Get the configured leave policy (approval thresholds, attachment rules, backdating limits) and upcoming public holidays.",
    input: z.object({ leave_type: z.string().optional() }),
    permission: "forms.leave",
    handler: async (_ctx, a) => {
      const policy = settingsService.get("leave_policy");
      const today = clock.today();
      const holidays = settingsService.get("holidays").filter((h) => h.date >= today).slice(0, 6);
      const types = a.leave_type ? { [a.leave_type]: policy.types[a.leave_type] } : policy.types;
      return {
        summary: `Approval needed above ${policy.approvalThresholdDays} working days; emergency contact above ${policy.emergencyContactRequiredOverDays} days.`,
        data: { types, approval_threshold_days: policy.approvalThresholdDays, emergency_contact_over_days: policy.emergencyContactRequiredOverDays, upcoming_holidays: holidays, weekends_excluded: policy.excludeWeekends },
      };
    },
  }),
  defineTool({
    name: "calculate_leave_days",
    label: "Calculate leave days",
    description: "Calculate working days between two dates using the company calendar (weekends and public holidays excluded per policy).",
    input: z.object({ start_date: isoDate, end_date: isoDate }),
    handler: async (_ctx, a) => {
      if (a.start_date > a.end_date) throw validationError("start_date is after end_date.");
      const c = calculateLeaveDays(a.start_date, a.end_date);
      return { summary: `${c.workingDays} working day(s) from ${formatDate(a.start_date)} to ${formatDate(a.end_date)}.`, data: { working_days: c.workingDays, calendar_days: c.calendarDays, excluded_holidays: c.excludedHolidays, excluded_weekend_days: c.excludedWeekends.length } };
    },
  }),
  defineTool({
    name: "check_date_conflicts",
    label: "Check date conflicts",
    description: "Check whether the employee already has leave that overlaps the given dates.",
    input: z.object({ start_date: isoDate, end_date: isoDate }),
    permission: "forms.leave",
    handler: async (ctx, a) => {
      const active = ctx.getWorkflow();
      const clashes = applicationService.findConflicts(ctx.employee.id, a.start_date, a.end_date, active?.applicationId);
      return { summary: clashes.length ? `Overlaps ${clashes.map((c) => c.reference).join(", ")}.` : "No overlapping leave.", data: { conflicts: clashes.map(appSummary) } };
    },
  }),
  defineTool({
    name: "validate_form",
    label: "Validate form",
    description: "Re-run all field validation and business rules on the active form and return the result.",
    input: z.object({}),
    requires: { activeWorkflow: true },
    handler: async (ctx) => {
      const s = wf(ctx);
      workflowEngine.evaluate(s, ctx.employee);
      workflowEngine.save(s);
      return { summary: s.validationErrors.length || s.missingFields.length ? `Not ready: ${s.missingFields.length} missing, ${s.validationErrors.length} error(s).` : "Form is valid and ready for confirmation.", data: { workflow: workflowEngine.snapshot(s) } };
    },
  }),
  defineTool({
    name: "save_draft",
    label: "Save draft",
    description: "Save the active form as a draft so the employee can come back to it later.",
    input: z.object({}),
    requires: { activeWorkflow: true },
    mutating: true,
    handler: async (ctx) => {
      const s = wf(ctx);
      const app = await workflowEngine.saveDraft(ctx.employee, s);
      return { summary: `Saved draft ${app.reference}.`, data: { draft: appSummary(app), workflow: workflowEngine.snapshot(workflowEngine.load(s.workflowId)) } };
    },
  }),
  defineTool({
    name: "get_draft",
    label: "Get drafts",
    description: "Get one saved draft by reference or id, or list all of the employee's unfinished drafts when no id is given.",
    input: z.object({ application_id: z.string().optional() }),
    handler: async (ctx, a) => {
      if (a.application_id) {
        const app = applicationService.getForRequester(ctx.employee, a.application_id);
        if (app.employeeId !== ctx.employee.id) throw permissionError("You can only view your own drafts.");
        return { summary: `${app.reference}: ${app.formName} (${app.status}).`, data: { draft: { ...appSummary(app), data: app.data } } };
      }
      const drafts = applicationService.listForEmployee(ctx.employee.id).filter((x) => ["draft", "awaiting_confirmation", "failed"].includes(x.status) && x.workflowId);
      const active = ctx.getWorkflow();
      return {
        summary: drafts.length ? `${drafts.length} draft(s).` : "No drafts.",
        data: { drafts: drafts.map((d) => ({ ...appSummary(d), in_this_conversation: d.workflowId === active?.workflowId && !!active && PRE_SUBMISSION.includes(active.stage) })) },
      };
    },
  }),
  defineTool({
    name: "resume_draft",
    label: "Resume draft",
    description: "Resume a saved draft in this conversation. Restores all collected fields and continues from the right step.",
    input: z.object({ application_id: z.string().describe("Draft reference (DRAFT-...) or application id") }),
    mutating: true,
    handler: async (ctx, a) => {
      const s = workflowEngine.resume(ctx.employee, a.application_id, ctx.conversationId);
      return { summary: `Resumed ${s.formName} (${s.reference}).`, data: { workflow: workflowEngine.snapshot(s), field_specs: fieldSpecs(s.formId) } };
    },
  }),
  defineTool({
    name: "submit_leave_application",
    label: "Submit leave application",
    description: "Submit the confirmed leave application. Only works after the employee has explicitly confirmed the current summary.",
    input: z.object({}),
    permission: "forms.leave",
    requires: { activeWorkflow: true, workflowType: "leave", confirmation: true },
    mutating: true,
    handler: async (ctx) => submitHandler(ctx),
  }),
  defineTool({
    name: "submit_business_form",
    label: "Submit business form",
    description: "Submit the confirmed business form (IT access, business request, expense claim, etc.). Only works after explicit employee confirmation.",
    input: z.object({}),
    requires: { activeWorkflow: true, workflowType: "business", confirmation: true },
    mutating: true,
    handler: async (ctx) => submitHandler(ctx),
  }),
  defineTool({
    name: "request_manager_approval",
    label: "Request approval",
    description: "(Re)send the approval request for the submitted application in this conversation, e.g. after the approval service was unavailable.",
    input: z.object({}),
    requires: { activeWorkflow: true },
    mutating: true,
    handler: async (ctx) => {
      const s = wf(ctx);
      if (s.stage !== "pending_approval") throw conflict("This application is not waiting for an approval request.");
      if (s.approval.requested) {
        return { summary: "Approval was already requested.", data: { reference: s.reference, approvals: applicationService.approvals(s.applicationId!).map((x) => ({ step: x.step, approver: x.approverName, role: labelRole(x.approverRole), status: x.status })) } };
      }
      await workflowEngine.requestApprovals(ctx.employee, s, { runId: ctx.runId });
      const fresh = workflowEngine.load(s.workflowId);
      return { summary: `Approval requested for ${fresh.reference}.`, data: { workflow: workflowEngine.snapshot(fresh) } };
    },
  }),
  defineTool({
    name: "get_application_status",
    label: "Get application status",
    description: "Get the status, approval stage and history of one of the employee's applications by reference.",
    input: z.object({ reference: z.string() }),
    handler: async (ctx, a) => {
      const app = applicationService.getForRequester(ctx.employee, a.reference);
      const approvals = applicationService.approvals(app.id).map((x) => ({ step: x.step, approver: x.approverName, role: labelRole(x.approverRole), status: x.status, comment: x.comment, decided_at: x.decidedAt }));
      return { summary: `${app.reference} is ${app.status.replace("_", " ")}${app.approvalStage ? ` (${app.approvalStage})` : ""}.`, data: { application: appSummary(app), approvals } };
    },
  }),
  defineTool({
    name: "list_employee_applications",
    label: "List applications",
    description: "List the current employee's applications, optionally filtered by status.",
    input: z.object({ status: z.enum(["draft", "awaiting_confirmation", "submitted", "pending_approval", "approved", "rejected", "failed", "cancelled"]).optional() }),
    handler: async (ctx, a) => {
      const apps = applicationService.listForEmployee(ctx.employee.id, a.status).filter((x) => x.status !== "cancelled" || a.status === "cancelled");
      return { summary: `${apps.length} application(s).`, data: { applications: apps.slice(0, 15).map(appSummary) } };
    },
  }),
  defineTool({
    name: "cancel_workflow",
    label: "Cancel form",
    description: "Cancel the form in progress in this conversation (discards the draft). Only for forms that have not been submitted.",
    input: z.object({ reason: z.string().optional() }),
    requires: { activeWorkflow: true },
    mutating: true,
    handler: async (ctx, a) => {
      const s = wf(ctx);
      if (!PRE_SUBMISSION.includes(s.stage)) throw conflict(`${s.reference} was already submitted; withdraw it from My Applications instead.`);
      const done = workflowEngine.cancel(ctx.employee, s, a.reason);
      return { summary: `Cancelled ${done.formName}.`, data: { cancelled: true, form: done.formName, reference: done.reference } };
    },
  }),
  defineTool({
    name: "provide_additional_info",
    label: "Provide information",
    description: "Send additional information an approver asked for on a pending application.",
    input: z.object({ reference: z.string(), information: z.string().min(3) }),
    mutating: true,
    handler: async (ctx, a) => {
      const app = approvalService.respondToInfoRequest(ctx.employee, a.reference, a.information);
      return { summary: `Sent the information on ${app.reference} back to the approver.`, data: { application: appSummary(app) } };
    },
  }),
];

async function submitHandler(ctx: ToolContext) {
  const s = wf(ctx);
  const { state, application, duplicate } = await workflowEngine.submit(ctx.employee, s, { runId: ctx.runId });
  const approvals = applicationService.approvals(application.id).map((x) => ({ step: x.step, approver: x.approverName, role: labelRole(x.approverRole), status: x.status, reason: x.reason }));
  return {
    summary: `${duplicate ? "Already submitted" : "Submitted"} as ${application.reference}; status ${application.status.replace("_", " ")}.`,
    data: {
      reference: application.reference, status: application.status, approval_stage: application.approvalStage, duplicate,
      approval_required: state.approval.required, approval_request_error: state.approval.requestError ?? null, approvals,
      workflow: workflowEngine.snapshot(state),
    },
  };
}

export const toolByName = new Map(TOOLS.map((t) => [t.name, t]));
export { isISODate };
