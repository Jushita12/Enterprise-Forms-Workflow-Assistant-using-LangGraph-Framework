import { getDb, json } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { AppError, conflict, notFound, permissionError, toAppError, validationError } from "../lib/errors.js";
import { newId, sha256, stableStringify } from "../lib/ids.js";
import { formatDate } from "../lib/dates.js";
import { evaluateCondition, isEmpty } from "../forms/conditions.js";
import { displayValue, normalizeValue } from "../forms/normalize.js";
import { getRule, type Issue } from "../forms/rules/index.js";
import type { FormTemplate, FieldDef } from "../forms/types.js";
import { templateService } from "../services/templates.js";
import { employeeService, type Employee } from "../services/employees.js";
import { applicationService, approvalService, applicationEvents, labelRole, type Application } from "../services/applications.js";
import { conversationService } from "../services/conversations.js";
import { settingsService } from "../services/settings.js";
import { logEvent } from "../observability/logger.js";
import { PRE_SUBMISSION, statusForStage, type ApprovalStepView, type Stage, type WorkflowState } from "./state.js";

export interface UpdateResult {
  state: WorkflowState;
  applied: string[];
  changed: string[];
  rejected: Array<{ field: string; message: string; code: string }>;
}

const ROLE_ORDER = ["manager", "it_security", "finance", "hr"];

function fingerprintOf(state: WorkflowState): string {
  const visible: Record<string, unknown> = {};
  for (const k of state.visibleFields) visible[k] = state.fields[k] ?? null;
  return sha256(stableStringify({ form: state.formId, fields: visible }));
}

function resolveApprover(role: string, employee: Employee): string {
  const approvers = settingsService.get("approvers");
  let id = role === "manager" ? employee.managerId ?? approvers.hr : approvers[role] ?? approvers.hr;
  if (id === employee.id) id = employee.managerId ?? "M2001";
  return id;
}

export function recordStage(workflowId: string, stage: Stage | string, status: "completed" | "failed" | "active" | "skipped", detail?: string, error?: string, durationMs?: number) {
  getDb()
    .prepare("INSERT INTO workflow_stages (workflow_id,stage,status,detail,error,at,duration_ms) VALUES (?,?,?,?,?,?,?)")
    .run(workflowId, stage, status, detail ?? null, error ?? null, clock.nowIso(), durationMs ?? null);
}

export const workflowEngine = {
  // ------------------------------------------------------------------ persistence
  load(id: string): WorkflowState {
    const r = getDb().prepare("SELECT state FROM workflows WHERE id=?").get(id) as { state: string } | undefined;
    if (!r) throw notFound(`Workflow ${id} not found`);
    return json.parse<WorkflowState>(r.state, null as unknown as WorkflowState);
  },
  loadForEmployee(employee: Employee, id: string): WorkflowState {
    const s = this.load(id);
    if (s.employeeId !== employee.id && employee.role !== "admin") throw permissionError("This workflow belongs to another employee.");
    return s;
  },
  activeForConversation(conversationId: string): WorkflowState | null {
    const c = conversationService.getRaw(conversationId);
    if (!c.activeWorkflowId) return null;
    try {
      return this.load(c.activeWorkflowId);
    } catch {
      return null;
    }
  },
  save(state: WorkflowState): WorkflowState {
    state.updatedAt = clock.nowIso();
    const status = statusForStage(state.stage);
    const done = ["completed", "cancelled"].includes(status) ? state.updatedAt : null;
    getDb()
      .prepare(`UPDATE workflows SET stage=?, status=?, state=?, application_id=?, conversation_id=?, updated_at=?, completed_at=COALESCE(completed_at, ?) WHERE id=?`)
      .run(state.stage, status, JSON.stringify(state), state.applicationId, state.conversationId, state.updatedAt, done, state.workflowId);
    // Autosave the draft record so nothing collected is ever lost.
    if (PRE_SUBMISSION.includes(state.stage) && state.submission.status !== "submitted") {
      const app = applicationService.upsertDraftSync({
        applicationId: state.applicationId,
        workflowId: state.workflowId,
        employeeId: state.employeeId,
        formId: state.formId,
        formName: state.formName,
        data: state.fields,
        status: state.stage === "awaiting_confirmation" ? "awaiting_confirmation" : "draft",
        leave: state.workflowType === "leave"
          ? { leaveType: state.fields.leave_type as string, startDate: state.fields.start_date as string, endDate: state.fields.end_date as string, days: state.fields.number_of_days as number }
          : undefined,
      });
      if (!state.applicationId) {
        state.applicationId = app.id;
        state.reference = app.reference;
        getDb().prepare("UPDATE workflows SET application_id=?, state=? WHERE id=?").run(app.id, JSON.stringify(state), state.workflowId);
      }
    }
    return state;
  },

  // ------------------------------------------------------------------ lifecycle
  start(employee: Employee, conversationId: string | null, formId: string, ctx: { runId?: string | null } = {}): WorkflowState {
    const template = templateService.find(formId);
    if (!template || !templateService.isEnabled(formId)) throw validationError(`There is no active form called '${formId}'.`);
    if (!employee.permissions.includes(template.permission)) {
      throw permissionError(`Your account does not have access to the ${template.name} form.`);
    }
    if (conversationId) {
      const current = this.activeForConversation(conversationId);
      if (current && current.formId === formId && PRE_SUBMISSION.includes(current.stage)) return current;
    }
    const now = clock.nowIso();
    const state: WorkflowState = {
      workflowId: newId("wf"),
      conversationId,
      employeeId: employee.id,
      formId,
      formName: template.name,
      workflowType: template.workflowType,
      stage: "intent_detection",
      fields: {},
      fieldSources: {},
      missingFields: [],
      requiredFields: [],
      visibleFields: [],
      pendingField: null,
      nextQuestion: null,
      validationErrors: [],
      warnings: [],
      approval: { required: false, steps: [], requested: false },
      policyInfo: {},
      meta: {},
      confirmation: { status: "none", fingerprint: null },
      submission: { status: "not_submitted", idempotencyKey: null, attempts: 0 },
      applicationId: null,
      reference: null,
      lastTool: null,
      counters: { userTurns: 0, clarificationTurns: 0, validationErrors: 0, retries: 0, toolCalls: 0, steps: 0 },
      createdAt: now,
      updatedAt: now,
    };
    for (const f of template.fields) {
      if (f.profileSource) {
        state.fields[f.key] = (employee as unknown as Record<string, unknown>)[f.profileSource] ?? null;
        state.fieldSources[f.key] = "profile";
      }
    }
    getDb()
      .prepare("INSERT INTO workflows (id,conversation_id,employee_id,form_id,stage,status,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(state.workflowId, conversationId, employee.id, formId, state.stage, "active", JSON.stringify(state), now, now);
    recordStage(state.workflowId, "intent_detection", "completed", `Intent mapped to ${template.name}`);
    recordStage(state.workflowId, "employee_retrieval", "completed", `${employee.name} (${employee.id}), ${employee.department}`);
    this.evaluate(state, employee, template);
    recordStage(state.workflowId, state.stage, "active", `${state.missingFields.length} field(s) to collect`);
    this.save(state);
    if (conversationId) conversationService.setActiveWorkflow(conversationId, state.workflowId);
    logEvent({ runId: ctx.runId, conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: state.stage, eventType: "workflow_started", status: "success", data: { formId } });
    return state;
  },

  // ------------------------------------------------------------------ evaluation
  /** Recompute derived state: computed fields, visibility, required/missing fields, validation, approvals, stage. */
  evaluate(state: WorkflowState, employee: Employee, template: FormTemplate = templateService.get(state.formId)): WorkflowState {
    const today = clock.today();
    // Enforce read-only profile fields (cannot be changed to another employee).
    for (const f of template.fields) {
      if (f.profileSource && f.readOnly) state.fields[f.key] = (employee as unknown as Record<string, unknown>)[f.profileSource] ?? null;
    }
    const errors: Issue[] = [];
    const warnings: Issue[] = [];
    const pluginRequired = new Set<string>();
    const approvals: Array<{ approver: string; reason: string }> = [];
    const policyInfo: Record<string, unknown> = {};
    for (const name of template.rules) {
      const rule = getRule(name);
      if (!rule) {
        warnings.push({ code: "RULE_MISSING", message: `Rule '${name}' is not registered.` });
        continue;
      }
      const r = rule({ template, employee, fields: state.fields, today, applicationId: state.applicationId, meta: state.meta });
      for (const [k, v] of Object.entries(r.computed ?? {})) {
        state.fields[k] = v;
        state.fieldSources[k] = "computed";
      }
      r.requiredFields?.forEach((k) => pluginRequired.add(k));
      errors.push(...(r.errors ?? []));
      warnings.push(...(r.warnings ?? []));
      approvals.push(...(r.approvals ?? []));
      Object.assign(policyInfo, r.info ?? {});
    }

    const visible: string[] = [];
    const required: string[] = [];
    const missing: string[] = [];
    const pluginErrorFields = new Set(errors.map((e) => e.field));
    for (const f of template.fields) {
      const shown = evaluateCondition(f.showWhen, state.fields, template, employee) || pluginRequired.has(f.key);
      if (!shown) {
        if (!isEmpty(state.fields[f.key])) delete state.fields[f.key];
        continue;
      }
      visible.push(f.key);
      if (f.computed) continue;
      const isRequired = f.required || (f.requiredWhen ? evaluateCondition(f.requiredWhen, state.fields, template, employee) : false) || pluginRequired.has(f.key);
      if (isRequired) required.push(f.key);
      const v = state.fields[f.key];
      if (isEmpty(v)) {
        if (isRequired) missing.push(f.key);
        continue;
      }
      if (!pluginErrorFields.has(f.key)) errors.push(...this.constraintErrors(f, v, state.fields, template, today));
    }

    // Approval chain: template rules + rule plugins + employee-specific policy.
    for (const rule of template.approvalRules) {
      if (evaluateCondition(rule.when, state.fields, template, employee)) approvals.push({ approver: rule.approver, reason: rule.reason });
    }
    if (employee.requiresAdditionalApproval) {
      approvals.push({ approver: "manager", reason: "Employee on probation: all requests need manager approval" });
      approvals.push({ approver: "hr", reason: "Employee on probation: HR approval required" });
    }
    const steps: ApprovalStepView[] = [];
    for (const role of ROLE_ORDER.concat([...new Set(approvals.map((a) => a.approver))].filter((r) => !ROLE_ORDER.includes(r)))) {
      const forRole = approvals.filter((a) => a.approver === role);
      if (!forRole.length) continue;
      const approverId = resolveApprover(role, employee);
      steps.push({ approverId, approverName: employeeService.find(approverId)?.name ?? approverId, approverRole: role, reason: [...new Set(forRole.map((a) => a.reason))].join("; ") });
    }

    state.visibleFields = visible;
    state.requiredFields = required;
    state.missingFields = missing;
    state.validationErrors = errors;
    state.warnings = warnings;
    state.policyInfo = policyInfo;
    if (!state.approval.requested) state.approval = { required: steps.length > 0, steps, requested: false };

    if (PRE_SUBMISSION.includes(state.stage) && state.submission.status !== "submitted") {
      const fieldErr = errors[0];
      state.pendingField = fieldErr?.field && missing.length === 0 ? fieldErr.field : missing[0] ?? fieldErr?.field ?? null;
      if (state.stage === "failed") {
        // stays failed until a retry succeeds or the employee changes something
      } else if (missing.length > 0) state.stage = "form_collection";
      else if (errors.length > 0) state.stage = "validation";
      else state.stage = "awaiting_confirmation";

      const fp = fingerprintOf(state);
      if (state.stage === "awaiting_confirmation" || state.stage === "failed") {
        if (state.confirmation.fingerprint !== fp) {
          if (state.confirmation.status === "confirmed") {
            logEvent({ workflowId: state.workflowId, employeeId: state.employeeId, conversationId: state.conversationId, stage: state.stage, eventType: "confirmation_invalidated", status: "warning", data: { reason: "Form changed after confirmation" } });
          }
          state.confirmation = { status: "requested", fingerprint: fp, confirmedAt: null, method: null };
          if (state.stage === "failed") state.stage = errors.length || missing.length ? "validation" : "awaiting_confirmation";
        }
      } else {
        if (state.confirmation.status === "confirmed") {
          logEvent({ workflowId: state.workflowId, employeeId: state.employeeId, conversationId: state.conversationId, stage: state.stage, eventType: "confirmation_invalidated", status: "warning", data: { reason: "Form no longer complete" } });
        }
        state.confirmation = { status: "none", fingerprint: null };
      }
      state.nextQuestion = this.nextQuestion(state, template);
    } else {
      state.pendingField = null;
      state.nextQuestion = null;
    }
    return state;
  },

  constraintErrors(f: FieldDef, v: unknown, fields: Record<string, unknown>, template: FormTemplate, today: string): Issue[] {
    const out: Issue[] = [];
    const val = f.validation;
    if (!val) return out;
    if (typeof v === "string") {
      if (val.minLength && v.length < val.minLength) out.push({ field: f.key, code: "TOO_SHORT", message: `${f.label} is too short; please give a bit more detail (at least ${val.minLength} characters).` });
      if (val.maxLength && v.length > val.maxLength) out.push({ field: f.key, code: "TOO_LONG", message: `${f.label} must be at most ${val.maxLength} characters.` });
      if (val.pattern && !new RegExp(val.pattern).test(v)) out.push({ field: f.key, code: "PATTERN", message: val.patternMessage ?? `${f.label} has an invalid format.` });
    }
    if (typeof v === "number") {
      if (val.min !== undefined && v < val.min) out.push({ field: f.key, code: "MIN", message: `${f.label} must be at least ${val.min}.` });
      if (val.max !== undefined && v > val.max) out.push({ field: f.key, code: "MAX", message: `${f.label} must be at most ${val.max}.` });
    }
    if (f.type === "date" && typeof v === "string") {
      if (val.notInPast && v < today) out.push({ field: f.key, code: "PAST_DATE", message: `${f.label} can't be in the past (${formatDate(v)}).` });
      if (val.afterField) {
        const other = fields[val.afterField];
        const otherDef = template.fields.find((x) => x.key === val.afterField);
        if (typeof other === "string" && v < other) out.push({ field: f.key, code: "BEFORE_OTHER", message: `${f.label} (${formatDate(v)}) must be on or after ${otherDef?.label.toLowerCase() ?? val.afterField} (${formatDate(other)}).` });
      }
    }
    return out;
  },

  nextQuestion(state: WorkflowState, template: FormTemplate): string | null {
    const err = state.validationErrors[0];
    if (err && state.missingFields.length === 0) return err.message;
    const key = state.missingFields[0];
    if (key) {
      const f = template.fields.find((x) => x.key === key)!;
      if (key === "end_date" && state.fields.start_date) return `Your leave starts on ${formatDate(state.fields.start_date as string)}. What is the last day?`;
      return f.prompt;
    }
    if (state.stage === "awaiting_confirmation") return "Everything is filled in. Please review the summary and confirm when you're ready to submit.";
    return null;
  },

  // ------------------------------------------------------------------ updates
  update(employee: Employee, state: WorkflowState, updates: Record<string, unknown>, source: "user" | "edit", ctx: { runId?: string | null } = {}): UpdateResult {
    if (!PRE_SUBMISSION.includes(state.stage) || state.submission.status === "submitted") {
      throw conflict(`This application is already ${state.stage.replace("_", " ")}${state.reference ? ` (${state.reference})` : ""}; it can no longer be edited.`);
    }
    const template = templateService.get(state.formId);
    const today = clock.today();
    const applied: string[] = [];
    const changed: string[] = [];
    const rejected: UpdateResult["rejected"] = [];
    const before = stableStringify(state.fields);
    for (const [key, raw] of Object.entries(updates)) {
      const f = template.fields.find((x) => x.key === key);
      if (!f) {
        rejected.push({ field: key, code: "UNKNOWN_FIELD", message: `The ${template.name} form has no field called '${key}'.` });
        continue;
      }
      if (f.computed) {
        if (key === "number_of_days") {
          const n = typeof raw === "number" ? raw : Number(String(raw).replace(/[^\d.]/g, ""));
          if (Number.isFinite(n) && n > 0) state.meta.statedDays = n;
        }
        continue;
      }
      if (f.profileSource && f.readOnly) {
        const current = state.fields[key];
        if (raw !== null && raw !== undefined && String(raw).trim().toLowerCase() !== String(current ?? "").toLowerCase()) {
          rejected.push({ field: key, code: "NOT_ALLOWED", message: `You can only submit applications for yourself (${employee.name}, ${employee.id}); the employee ID can't be changed.` });
          logEvent({ runId: ctx.runId, conversationId: state.conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: state.stage, eventType: "security_violation", status: "blocked", error: `Attempt to set ${key}=${String(raw)}`, data: { field: key } });
        }
        continue;
      }
      const n = normalizeValue(f, raw, { today, employeeId: employee.id });
      if (!n.ok) {
        rejected.push({ field: key, code: "INVALID_VALUE", message: n.error });
        continue;
      }
      applied.push(key);
      if (stableStringify(state.fields[key] ?? null) !== stableStringify(n.value)) {
        changed.push(key);
        if (n.value === null) delete state.fields[key];
        else state.fields[key] = n.value;
        state.fieldSources[key] = source;
      }
    }
    // When only a start date was given for a single-day request, the caller sets both; when a
    // new start date makes the old end date earlier than it, drop the stale end date.
    if (changed.includes("start_date") && !changed.includes("end_date") && typeof state.fields.end_date === "string" && (state.fields.end_date as string) < (state.fields.start_date as string)) {
      delete state.fields.end_date;
    }
    if (changed.includes("start_date") || changed.includes("end_date")) delete state.meta.statedDays;
    if (typeof updates.number_of_days !== "undefined" && state.meta.statedDays === undefined) {
      const n = Number(updates.number_of_days);
      if (Number.isFinite(n) && n > 0) state.meta.statedDays = n;
    }
    const prevStage = state.stage;
    const prevErrors = state.validationErrors.length;
    this.evaluate(state, employee, template);
    if (changed.length || rejected.length) state.counters.validationErrors += rejected.length + (stableStringify(state.fields) !== before ? state.validationErrors.length : 0);
    void prevErrors;
    if (state.stage !== prevStage || changed.length) {
      recordStage(
        state.workflowId,
        state.stage === "awaiting_confirmation" ? "validation" : state.stage,
        state.validationErrors.length ? "failed" : state.stage === "awaiting_confirmation" ? "completed" : "active",
        changed.length ? `Updated: ${changed.join(", ")}` : undefined,
        state.validationErrors.map((e) => e.message).join(" | ") || undefined,
      );
      if (state.workflowType === "leave" && state.policyInfo.calculation && changed.some((c) => ["start_date", "end_date", "leave_type"].includes(c))) {
        const bal = state.policyInfo.balance as { available: number } | null;
        recordStage(state.workflowId, "balance_check", state.validationErrors.some((e) => e.code === "INSUFFICIENT_BALANCE") ? "failed" : "completed", `${state.fields.number_of_days ?? "?"} day(s) requested, ${bal?.available ?? "n/a"} available`);
      }
      if (state.stage === "awaiting_confirmation" && prevStage !== "awaiting_confirmation") recordStage(state.workflowId, "awaiting_confirmation", "active", "Preview shown; waiting for employee confirmation");
    }
    this.save(state);
    logEvent({
      runId: ctx.runId, conversationId: state.conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: state.stage, eventType: "validation",
      status: rejected.length || state.validationErrors.length ? "warning" : "success",
      data: { source, changed, rejected, errors: state.validationErrors, missing: state.missingFields },
    });
    return { state, applied, changed, rejected };
  },

  // ------------------------------------------------------------------ confirmation & submission
  /** Record explicit human confirmation. Only callable from user-originated actions, never by the model. */
  confirm(employee: Employee, state: WorkflowState, fingerprint: string | null, method: "button" | "message", ctx: { runId?: string | null } = {}): WorkflowState {
    if (state.employeeId !== employee.id) throw permissionError("Only the applicant can confirm this application.");
    this.evaluate(state, employee);
    if (!["awaiting_confirmation", "failed"].includes(state.stage)) {
      throw conflict(state.missingFields.length || state.validationErrors.length ? "The form isn't complete yet, so it can't be confirmed." : `Nothing to confirm (stage: ${state.stage}).`);
    }
    const fp = fingerprintOf(state);
    if (fingerprint && fingerprint !== fp) throw conflict("The form changed since you reviewed it. Please review the latest summary before confirming.");
    state.confirmation = { status: "confirmed", fingerprint: fp, confirmedAt: clock.nowIso(), method };
    state.submission.idempotencyKey = `idem_${state.workflowId}_${fp.slice(0, 24)}`;
    recordStage(state.workflowId, "confirmation", "completed", `Confirmed by employee via ${method}`);
    this.save(state);
    logEvent({ runId: ctx.runId, conversationId: state.conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: state.stage, eventType: "confirmation", status: "success", data: { method } });
    return state;
  },

  isConfirmed(state: WorkflowState): boolean {
    return state.confirmation.status === "confirmed" && state.confirmation.fingerprint === fingerprintOf(state);
  },

  async submit(employee: Employee, state: WorkflowState, ctx: { runId?: string | null } = {}): Promise<{ state: WorkflowState; application: Application; duplicate: boolean }> {
    if (state.employeeId !== employee.id) throw permissionError("You can only submit your own applications.");
    if (state.submission.status === "submitted" && state.applicationId) {
      return { state, application: applicationService.get(state.applicationId), duplicate: true };
    }
    const template = templateService.get(state.formId);
    if (!employee.permissions.includes(template.permission)) throw permissionError(`Your account does not have access to the ${template.name} form.`);
    const confirmedFp = state.confirmation.fingerprint;
    const wasConfirmed = state.confirmation.status === "confirmed";
    // A previous attempt may have reached the backend before timing out: reuse it instead of re-validating.
    const prior = state.submission.idempotencyKey ? applicationService.findByIdempotencyKey(state.submission.idempotencyKey) : undefined;
    if (!prior) this.evaluate(state, employee, template);
    if (!prior && (state.missingFields.length || state.validationErrors.length)) {
      this.save(state);
      throw validationError(`The form can't be submitted yet: ${state.validationErrors[0]?.message ?? `missing ${state.missingFields.join(", ")}`}`);
    }
    if (!wasConfirmed || (!prior && confirmedFp !== fingerprintOf(state))) {
      throw new AppError("permission", "Submission blocked: the employee has not confirmed the current version of this form.");
    }
    state.confirmation = { ...state.confirmation, status: "confirmed", fingerprint: confirmedFp };
    state.stage = "submitting";
    state.submission.status = "submitting";
    state.submission.attempts += 1;
    if (state.submission.attempts > 1) state.counters.retries += 1;
    this.save(state);
    recordStage(state.workflowId, "submitting", "active", `Attempt ${state.submission.attempts} to ${template.submission.destination}`);
    const started = Date.now();
    const leave = state.workflowType === "leave"
      ? {
          leaveType: state.fields.leave_type as string,
          startDate: state.fields.start_date as string,
          endDate: state.fields.end_date as string,
          days: state.fields.number_of_days as number,
          requiresBalance: !!settingsService.get("leave_policy").types[state.fields.leave_type as string]?.requiresBalance,
        }
      : undefined;
    let result: { application: Application; duplicate: boolean };
    try {
      result = await applicationService.submit({
        idempotencyKey: state.submission.idempotencyKey!,
        applicationId: state.applicationId!,
        employee,
        formId: state.formId,
        referencePrefix: template.submission.referencePrefix,
        destination: template.submission.destination,
        data: { ...state.fields },
        approvalRequired: state.approval.required,
        leave,
      });
    } catch (err) {
      const e = toAppError(err);
      state.stage = "failed";
      state.submission.status = "failed";
      state.submission.lastError = e.message;
      state.submission.retryable = e.retryable;
      this.save(state);
      recordStage(state.workflowId, "submitting", "failed", `Attempt ${state.submission.attempts}`, e.message, Date.now() - started);
      if (state.applicationId) applicationService.markFailed(state.applicationId, e.message);
      throw e;
    }
    const app = result.application;
    state.applicationId = app.id;
    state.reference = app.reference;
    state.submission = { ...state.submission, status: "submitted", lastError: null, submittedAt: app.submittedAt };
    recordStage(state.workflowId, "submitting", "completed", `${result.duplicate ? "Recovered existing submission" : "Submitted"} ${app.reference}`, undefined, Date.now() - started);
    logEvent({ runId: ctx.runId, conversationId: state.conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: "submitting", eventType: "submission", status: "success", data: { reference: app.reference, duplicate: result.duplicate, attempts: state.submission.attempts } });
    if (state.approval.required) {
      state.stage = "pending_approval";
      this.save(state);
      await this.requestApprovals(employee, state, ctx).catch(() => undefined);
    } else {
      state.stage = "completed";
      recordStage(state.workflowId, "completed", "completed", app.status === "approved" ? "Auto-approved by policy" : `Delivered to ${template.submission.destination}`);
      this.save(state);
    }
    return { state, application: applicationService.get(app.id), duplicate: result.duplicate };
  },

  async requestApprovals(employee: Employee, state: WorkflowState, ctx: { runId?: string | null } = {}) {
    if (!state.applicationId || state.submission.status !== "submitted") throw conflict("The application has not been submitted yet.");
    try {
      const approvals = await approvalService.requestApprovals(
        state.applicationId,
        state.approval.steps.map((s) => ({ approverId: s.approverId, approverRole: s.approverRole, reason: s.reason })),
      );
      state.approval.requested = true;
      state.approval.requestError = null;
      recordStage(state.workflowId, "approval_requested", "completed", state.approval.steps.map((s) => `${labelRole(s.approverRole)}: ${s.approverName}`).join(" → "));
      recordStage(state.workflowId, "pending_approval", "active", "Workflow paused until approvers decide");
      this.save(state);
      logEvent({ runId: ctx.runId, conversationId: state.conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: "pending_approval", eventType: "approval_requested", status: "success", data: { steps: state.approval.steps } });
      return approvals;
    } catch (err) {
      const e = toAppError(err);
      state.approval.requestError = e.message;
      getDb().prepare("UPDATE applications SET approval_stage=?, updated_at=? WHERE id=?").run("Approval request failed - will retry", clock.nowIso(), state.applicationId);
      recordStage(state.workflowId, "approval_requested", "failed", undefined, e.message);
      this.save(state);
      logEvent({ runId: ctx.runId, conversationId: state.conversationId, workflowId: state.workflowId, employeeId: employee.id, stage: "pending_approval", eventType: "approval_requested", status: "error", error: e.message });
      throw e;
    }
  },

  // ------------------------------------------------------------------ drafts, resume, cancel
  async saveDraft(employee: Employee, state: WorkflowState) {
    if (!PRE_SUBMISSION.includes(state.stage)) throw conflict("Only applications that are still being filled in can be saved as drafts.");
    const app = await applicationService.saveDraft({
      applicationId: state.applicationId, workflowId: state.workflowId, employeeId: employee.id, formId: state.formId, formName: state.formName,
      data: state.fields, status: state.stage === "awaiting_confirmation" ? "awaiting_confirmation" : "draft",
    });
    state.applicationId = app.id;
    state.reference = app.reference;
    this.save(state);
    return app;
  },

  resume(employee: Employee, idOrRef: string, conversationId: string): WorkflowState {
    const app = applicationService.getForRequester(employee, idOrRef);
    if (app.employeeId !== employee.id) throw permissionError("You can only resume your own drafts.");
    if (!["draft", "awaiting_confirmation", "failed"].includes(app.status) || !app.workflowId) {
      throw conflict(`${app.reference} is ${app.status.replace("_", " ")} and can't be resumed as a draft.`);
    }
    const state = this.load(app.workflowId);
    state.conversationId = conversationId;
    this.evaluate(state, employee);
    recordStage(state.workflowId, "resumed", "completed", `Resumed in conversation ${conversationId}`);
    this.save(state);
    conversationService.setActiveWorkflow(conversationId, state.workflowId);
    return state;
  },

  cancel(employee: Employee, state: WorkflowState, reason?: string): WorkflowState {
    if (state.employeeId !== employee.id) throw permissionError("Only the applicant can cancel.");
    if (state.applicationId) {
      const app = applicationService.get(state.applicationId);
      if (["draft", "awaiting_confirmation", "failed", "pending_approval"].includes(app.status)) applicationService.cancel(employee, app.id, reason);
    }
    state.stage = "cancelled";
    recordStage(state.workflowId, "cancelled", "completed", reason ?? "Cancelled by employee");
    this.save(state);
    if (state.conversationId) {
      const c = conversationService.getRaw(state.conversationId);
      if (c.activeWorkflowId === state.workflowId) conversationService.setActiveWorkflow(state.conversationId, null);
    }
    return state;
  },

  // ------------------------------------------------------------------ views
  view(state: WorkflowState) {
    const template = templateService.get(state.formId);
    return {
      workflowId: state.workflowId,
      conversationId: state.conversationId,
      formId: state.formId,
      formName: state.formName,
      stage: state.stage,
      status: statusForStage(state.stage),
      reference: state.reference,
      applicationId: state.applicationId,
      fields: template.fields
        .filter((f) => state.visibleFields.includes(f.key))
        .map((f) => ({
          key: f.key, label: f.label, type: f.type, value: state.fields[f.key] ?? null, display: displayValue(f, state.fields[f.key]),
          required: state.requiredFields.includes(f.key), missing: state.missingFields.includes(f.key),
          readOnly: !!(f.readOnly || f.computed), computed: !!f.computed, options: f.options?.map((o) => ({ value: o.value, label: o.label })),
          errors: state.validationErrors.filter((e) => e.field === f.key).map((e) => e.message), source: state.fieldSources[f.key] ?? null, help: f.help,
        })),
      missingFields: state.missingFields,
      pendingField: state.pendingField,
      nextQuestion: state.nextQuestion,
      validationErrors: state.validationErrors,
      warnings: state.warnings,
      approval: state.approval,
      policyInfo: state.policyInfo,
      confirmation: state.confirmation,
      submission: state.submission,
      canConfirm: ["awaiting_confirmation", "failed"].includes(state.stage) && state.missingFields.length === 0 && state.validationErrors.length === 0,
      updatedAt: state.updatedAt,
    };
  },

  /** Compact snapshot given to the model (system prompt and tool results). */
  snapshot(state: WorkflowState) {
    const template = templateService.get(state.formId);
    const fields: Record<string, unknown> = {};
    for (const k of state.visibleFields) {
      const f = template.fields.find((x) => x.key === k)!;
      fields[k] = state.fields[k] === undefined ? null : f.type === "file" ? displayValue(f, state.fields[k]) : state.fields[k];
    }
    return {
      workflow_id: state.workflowId,
      form_id: state.formId,
      form_name: state.formName,
      workflow_type: state.workflowType,
      stage: state.stage,
      fields,
      summary: template.fields
        .filter((f) => state.visibleFields.includes(f.key) && !isEmpty(state.fields[f.key]))
        .map((f) => `${f.label}: ${f.type === "date" ? formatDate(state.fields[f.key] as string) : displayValue(f, state.fields[f.key])}`),
      labels: Object.fromEntries(template.fields.map((f) => [f.key, f.label])),
      missing_fields: state.missingFields,
      pending_field: state.pendingField,
      next_question: state.nextQuestion,
      validation_errors: state.validationErrors.map((e) => ({ field: e.field, code: e.code, message: e.message })),
      warnings: state.warnings.map((w) => w.message),
      approval_required: state.approval.required,
      approvers: state.approval.steps.map((s) => `${labelRole(s.approverRole)}: ${s.approverName} (${s.reason})`),
      confirmation: state.confirmation.status,
      submission: state.submission.status,
      submission_error: state.submission.lastError ?? null,
      reference: state.reference,
    };
  },
};

// ---------------------------------------------------------------------- approval resume hook
/** When an approver decides, resume the paused workflow from the right point and notify the employee. */
applicationEvents.on("changed", ({ application, event, approver, comment }: { application: Application; event: string; approver?: Employee; comment?: string }) => {
  if (!application.workflowId) return;
  let state: WorkflowState;
  try {
    state = workflowEngine.load(application.workflowId);
  } catch {
    return;
  }
  const by = approver ? ` by ${approver.name}` : "";
  let message: string | null = null;
  switch (event) {
    case "approved":
      state.stage = "completed";
      recordStage(state.workflowId, "approval_decision", "completed", `Approved${by}`);
      recordStage(state.workflowId, "completed", "completed", "Workflow resumed and completed after approval");
      message = `Good news: ${application.reference} (${application.formName}) was approved${by}.${comment ? ` Comment: "${comment}"` : ""}`;
      break;
    case "step_approved":
      state.stage = "pending_approval";
      recordStage(state.workflowId, "approval_decision", "completed", `Step approved${by}; next: ${application.approvalStage}`);
      message = `${application.reference} was approved${by}. It now needs: ${application.approvalStage}.`;
      break;
    case "rejected":
      state.stage = "rejected";
      recordStage(state.workflowId, "approval_decision", "failed", `Rejected${by}`, comment);
      message = `${application.reference} (${application.formName}) was rejected${by}.${comment ? ` Reason: "${comment}"` : ""} You can start a new request if you'd like to change it and try again.`;
      break;
    case "info_requested":
      state.stage = "info_requested";
      recordStage(state.workflowId, "approval_decision", "active", `More information requested${by}`, comment);
      message = `${approver?.name ?? "Your approver"} needs more information on ${application.reference}: "${comment}". Reply here with the details and I'll send them back.`;
      break;
    case "info_provided":
      state.stage = "pending_approval";
      recordStage(state.workflowId, "pending_approval", "active", "Information provided; back with approver");
      break;
    case "cancelled":
      if (state.stage !== "cancelled") {
        state.stage = "cancelled";
        recordStage(state.workflowId, "cancelled", "completed", "Cancelled by employee");
      }
      break;
    default:
      return;
  }
  workflowEngine.save(state);
  logEvent({ conversationId: state.conversationId, workflowId: state.workflowId, employeeId: state.employeeId, stage: state.stage, eventType: "workflow_resumed", status: "success", data: { event, reference: application.reference } });
  if (message && state.conversationId) {
    conversationService.append(state.conversationId, "assistant", message, { kind: "approval_update", reference: application.reference, event });
  }
});
