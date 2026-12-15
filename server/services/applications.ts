import { EventEmitter } from "node:events";
import { getDb, json } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { conflict, notFound, permissionError, validationError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { employeeService, type Employee } from "./employees.js";
import { simulateBackend } from "./simulation.js";
import { settingsService } from "./settings.js";

export type ApplicationStatus =
  | "draft"
  | "awaiting_confirmation"
  | "submitted"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "failed"
  | "cancelled";

export interface Application {
  id: string;
  reference: string;
  employeeId: string;
  formId: string;
  formName: string;
  status: ApplicationStatus;
  approvalStage: string | null;
  data: Record<string, unknown>;
  idempotencyKey: string | null;
  workflowId: string | null;
  leaveType: string | null;
  startDate: string | null;
  endDate: string | null;
  days: number | null;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Approval {
  id: string;
  applicationId: string;
  step: number;
  approverId: string;
  approverName?: string;
  approverRole: string;
  reason: string;
  status: "waiting" | "pending" | "approved" | "rejected" | "info_requested";
  comment: string | null;
  requestedAt: string | null;
  decidedAt: string | null;
}

export interface ApprovalStep {
  approverId: string;
  approverRole: string;
  reason: string;
}

export interface LeaveMeta {
  leaveType: string;
  startDate: string;
  endDate: string;
  days: number;
  requiresBalance: boolean;
}

export interface DraftInput {
  applicationId?: string | null;
  workflowId: string;
  employeeId: string;
  formId: string;
  formName: string;
  data: Record<string, unknown>;
  status: "draft" | "awaiting_confirmation";
  leave?: Partial<LeaveMeta>;
}

/** Emitted when an approval decision changes an application. The workflow engine listens to resume workflows. */
export const applicationEvents = new EventEmitter();

const ACTIVE_LEAVE: ApplicationStatus[] = ["submitted", "pending_approval", "approved"];

function mapApp(r: any): Application {
  return {
    id: r.id, reference: r.reference, employeeId: r.employee_id, formId: r.form_id, formName: r.form_name, status: r.status,
    approvalStage: r.approval_stage, data: json.parse(r.data, {}), idempotencyKey: r.idempotency_key, workflowId: r.workflow_id,
    leaveType: r.leave_type, startDate: r.start_date, endDate: r.end_date, days: r.days, submittedAt: r.submitted_at,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function mapApproval(r: any): Approval {
  return {
    id: r.id, applicationId: r.application_id, step: r.step, approverId: r.approver_id, approverName: r.approver_name, approverRole: r.approver_role,
    reason: r.reason, status: r.status, comment: r.comment, requestedAt: r.requested_at, decidedAt: r.decided_at,
  };
}

function addHistory(appId: string, event: string, actorId: string | null, detail?: string) {
  getDb().prepare("INSERT INTO application_history (application_id,event,actor_id,detail,at) VALUES (?,?,?,?,?)").run(appId, event, actorId, detail ?? null, clock.nowIso());
}

function nextReference(prefix: string): string {
  const year = clock.today().slice(0, 4);
  const rows = getDb().prepare("SELECT reference FROM applications WHERE reference NOT LIKE 'DRAFT-%'").all() as { reference: string }[];
  let max = 200;
  for (const { reference } of rows) {
    const m = /-(\d{6})$/.exec(reference);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${year}-${String(max + 1).padStart(6, "0")}`;
}

export const applicationService = {
  get(id: string): Application {
    const r = getDb().prepare("SELECT * FROM applications WHERE id=?").get(id);
    if (!r) throw notFound(`Application ${id} not found`);
    return mapApp(r);
  },
  find(idOrRef: string): Application | undefined {
    const r = getDb().prepare("SELECT * FROM applications WHERE id=? OR reference=? COLLATE NOCASE").get(idOrRef, idOrRef);
    return r ? mapApp(r) : undefined;
  },
  /** Access-controlled lookup: owner, an approver on the application, or an admin. */
  getForRequester(requester: Employee, idOrRef: string): Application {
    const app = this.find(idOrRef);
    if (!app) throw notFound(`No application found for '${idOrRef}'`);
    if (app.employeeId === requester.id || requester.role === "admin") return app;
    const isApprover = getDb().prepare("SELECT 1 FROM approvals WHERE application_id=? AND approver_id=?").get(app.id, requester.id);
    if (isApprover) return app;
    throw permissionError("You do not have access to this application.");
  },
  findByIdempotencyKey(key: string): Application | undefined {
    const r = getDb().prepare("SELECT * FROM applications WHERE idempotency_key=?").get(key);
    return r ? mapApp(r) : undefined;
  },
  listForEmployee(employeeId: string, status?: string): Application[] {
    const rows = status
      ? getDb().prepare("SELECT * FROM applications WHERE employee_id=? AND status=? ORDER BY updated_at DESC").all(employeeId, status)
      : getDb().prepare("SELECT * FROM applications WHERE employee_id=? ORDER BY updated_at DESC").all(employeeId);
    return rows.map(mapApp);
  },
  listAll(): Application[] {
    return getDb().prepare("SELECT * FROM applications ORDER BY updated_at DESC").all().map(mapApp);
  },
  history(appId: string) {
    return getDb()
      .prepare("SELECT h.*, e.name AS actor_name FROM application_history h LEFT JOIN employees e ON e.id=h.actor_id WHERE application_id=? ORDER BY h.id")
      .all(appId) as Array<{ event: string; actor_id: string; actor_name: string; detail: string; at: string }>;
  },
  approvals(appId: string): Approval[] {
    return getDb()
      .prepare("SELECT a.*, e.name AS approver_name FROM approvals a LEFT JOIN employees e ON e.id=a.approver_id WHERE application_id=? ORDER BY step")
      .all(appId)
      .map(mapApproval);
  },

  /** Create or update the draft record that mirrors an in-progress workflow (synchronous, used for autosave). */
  upsertDraftSync(input: DraftInput): Application {
    const now = clock.nowIso();
    const db = getDb();
    if (input.applicationId) {
      const existing = this.get(input.applicationId);
      if (!["draft", "awaiting_confirmation", "failed"].includes(existing.status)) return existing;
      db.prepare(`UPDATE applications SET data=?, status=?, leave_type=?, start_date=?, end_date=?, days=?, updated_at=? WHERE id=?`).run(
        JSON.stringify(input.data), input.status, input.leave?.leaveType ?? null, input.leave?.startDate ?? null, input.leave?.endDate ?? null,
        input.leave?.days ?? null, now, input.applicationId,
      );
      return this.get(input.applicationId);
    }
    const id = newId("app");
    const reference = `DRAFT-${id.slice(-6).toUpperCase()}`;
    db.prepare(`INSERT INTO applications (id,reference,employee_id,form_id,form_name,status,approval_stage,data,idempotency_key,workflow_id,leave_type,start_date,end_date,days,submitted_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,NULL,?,NULL,?,?,?,?,?,NULL,?,?)`).run(
      id, reference, input.employeeId, input.formId, input.formName, input.status, JSON.stringify(input.data), input.workflowId,
      input.leave?.leaveType ?? null, input.leave?.startDate ?? null, input.leave?.endDate ?? null, input.leave?.days ?? null, now, now,
    );
    addHistory(id, "draft_created", input.employeeId, "Draft started in the assistant");
    return this.get(id);
  },

  /** Backend API: explicit "save draft" (goes through the simulated backend). */
  async saveDraft(input: DraftInput): Promise<Application> {
    return simulateBackend("draft", () => {
      const app = this.upsertDraftSync(input);
      addHistory(app.id, "draft_saved", input.employeeId);
      return app;
    });
  },

  /** Leave applications by this employee that overlap the given range. */
  findConflicts(employeeId: string, start: string, end: string, excludeId?: string | null): Application[] {
    const rows = getDb()
      .prepare(`SELECT * FROM applications WHERE employee_id=? AND form_id='leave_application' AND start_date IS NOT NULL
        AND status IN (${ACTIVE_LEAVE.map(() => "?").join(",")}) AND start_date <= ? AND end_date >= ? AND id != ?`)
      .all(employeeId, ...ACTIVE_LEAVE, end, start, excludeId ?? "");
    return rows.map(mapApp);
  },

  /**
   * Backend API: submit an application. Idempotent on `idempotencyKey`:
   * a retry after a timeout returns the already-created submission instead of a duplicate.
   */
  async submit(input: {
    idempotencyKey: string;
    applicationId: string;
    employee: Employee;
    formId: string;
    referencePrefix: string;
    destination: string;
    data: Record<string, unknown>;
    approvalRequired: boolean;
    leave?: LeaveMeta;
  }): Promise<{ application: Application; duplicate: boolean }> {
    const existing = getDb().prepare("SELECT * FROM applications WHERE idempotency_key=?").get(input.idempotencyKey);
    if (existing) return { application: mapApp(existing), duplicate: true };

    return simulateBackend("submission", () => {
      const db = getDb();
      return db.transaction(() => {
        const again = db.prepare("SELECT * FROM applications WHERE idempotency_key=?").get(input.idempotencyKey);
        if (again) return { application: mapApp(again), duplicate: true };
        const draft = this.get(input.applicationId);
        if (draft.employeeId !== input.employee.id) throw permissionError("You can only submit your own applications.");
        if (!["draft", "awaiting_confirmation", "failed"].includes(draft.status)) {
          throw conflict(`Application ${draft.reference} was already ${draft.status.replace("_", " ")}.`);
        }
        if (input.leave) {
          const clash = this.findConflicts(input.employee.id, input.leave.startDate, input.leave.endDate, draft.id);
          if (clash.length) throw validationError(`Overlaps with ${clash[0].reference} (${clash[0].startDate} to ${clash[0].endDate}).`);
        }
        const reference = nextReference(input.referencePrefix);
        const now = clock.nowIso();
        let status: ApplicationStatus;
        let stage: string;
        if (input.approvalRequired) {
          status = "pending_approval";
          stage = "Awaiting approval request";
        } else if (input.leave) {
          status = "approved";
          stage = "Auto-approved by leave policy";
        } else {
          status = "submitted";
          stage = `Sent to ${input.destination}`;
        }
        db.prepare(`UPDATE applications SET reference=?, status=?, approval_stage=?, data=?, idempotency_key=?, submitted_at=?, updated_at=?,
          leave_type=?, start_date=?, end_date=?, days=? WHERE id=?`).run(
          reference, status, stage, JSON.stringify(input.data), input.idempotencyKey, now, now,
          input.leave?.leaveType ?? null, input.leave?.startDate ?? null, input.leave?.endDate ?? null, input.leave?.days ?? null, draft.id,
        );
        if (input.leave?.requiresBalance) {
          if (status === "approved") employeeService.adjustBalance(input.employee.id, input.leave.leaveType, { used: input.leave.days });
          else employeeService.adjustBalance(input.employee.id, input.leave.leaveType, { pending: input.leave.days });
        }
        addHistory(draft.id, "submitted", input.employee.id, `Submitted as ${reference} to ${input.destination}`);
        if (status === "approved") addHistory(draft.id, "approved", null, "Auto-approved: within policy, no approval required");
        return { application: this.get(draft.id), duplicate: false };
      })();
    });
  },

  /** Cancel a draft / awaiting-confirmation application, or withdraw a pending one. */
  cancel(requester: Employee, idOrRef: string, reason?: string): Application {
    const app = this.getForRequester(requester, idOrRef);
    if (app.employeeId !== requester.id) throw permissionError("Only the applicant can cancel an application.");
    if (!["draft", "awaiting_confirmation", "pending_approval", "failed"].includes(app.status)) {
      throw conflict(`An application that is ${app.status.replace("_", " ")} cannot be cancelled.`);
    }
    const db = getDb();
    db.transaction(() => {
      if (app.status === "pending_approval" && app.leaveType && app.days) {
        employeeService.adjustBalance(app.employeeId, app.leaveType, { pending: -app.days });
      }
      db.prepare("UPDATE applications SET status='cancelled', approval_stage='Cancelled by employee', updated_at=? WHERE id=?").run(clock.nowIso(), app.id);
      db.prepare("UPDATE approvals SET status='rejected', comment='Withdrawn by employee', decided_at=? WHERE application_id=? AND status IN ('pending','waiting','info_requested')").run(clock.nowIso(), app.id);
      addHistory(app.id, "cancelled", requester.id, reason ?? "Cancelled by employee");
    })();
    const updated = this.get(app.id);
    applicationEvents.emit("changed", { application: updated, event: "cancelled" });
    return updated;
  },

  markFailed(appId: string, error: string) {
    getDb().prepare("UPDATE applications SET approval_stage=?, updated_at=? WHERE id=?").run(`Last submission attempt failed: ${error}`, clock.nowIso(), appId);
    addHistory(appId, "submission_failed", null, error);
  },
  addHistory,
};

export const approvalService = {
  /** Backend API: create the approval chain. Idempotent per application. */
  async requestApprovals(appId: string, steps: ApprovalStep[]): Promise<Approval[]> {
    return simulateBackend("approval", () => {
      const db = getDb();
      const existing = applicationService.approvals(appId).filter((a: Approval) => a.status !== "rejected");
      if (existing.length) return existing;
      const now = clock.nowIso();
      db.transaction(() => {
        steps.forEach((s, i) => {
          db.prepare("INSERT INTO approvals (id,application_id,step,approver_id,approver_role,reason,status,comment,requested_at,decided_at) VALUES (?,?,?,?,?,?,?,NULL,?,NULL)").run(
            newId("apr"), appId, i + 1, s.approverId, s.approverRole, s.reason, i === 0 ? "pending" : "waiting", i === 0 ? now : null,
          );
        });
        const first = employeeService.find(steps[0].approverId);
        db.prepare("UPDATE applications SET approval_stage=?, updated_at=? WHERE id=?").run(
          `${labelRole(steps[0].approverRole)} approval (${first?.name ?? steps[0].approverId})${steps.length > 1 ? ` - step 1 of ${steps.length}` : ""}`, now, appId,
        );
        addHistory(appId, "approval_requested", null, steps.map((s) => `${labelRole(s.approverRole)}: ${s.reason}`).join("; "));
      })();
      return applicationService.approvals(appId);
    });
  },

  listForApprover(approverId: string, status?: string) {
    const rows = getDb()
      .prepare(`SELECT a.*, e.name AS approver_name FROM approvals a LEFT JOIN employees e ON e.id=a.approver_id
        WHERE a.approver_id=? ${status ? "AND a.status=?" : "AND a.status != 'waiting'"} ORDER BY a.requested_at DESC`)
      .all(...(status ? [approverId, status] : [approverId]));
    return rows.map(mapApproval).map((a) => ({ approval: a, application: applicationService.get(a.applicationId) }));
  },

  decide(approver: Employee, approvalId: string, decision: "approve" | "reject" | "request_info", comment?: string) {
    const db = getDb();
    const row = db.prepare("SELECT * FROM approvals WHERE id=?").get(approvalId);
    if (!row) throw notFound("Approval not found");
    const approval = mapApproval(row);
    if (approval.approverId !== approver.id && !(approver.role === "admin" && approver.approverRoles.includes(approval.approverRole))) {
      throw permissionError("You are not the approver for this request.");
    }
    if (!approver.permissions.includes("approvals.decide")) throw permissionError("You are not allowed to decide approvals.");
    if (approval.status !== "pending") throw conflict(`This approval is already ${approval.status.replace("_", " ")}.`);
    if ((decision === "reject" || decision === "request_info") && !comment?.trim()) {
      throw validationError(decision === "reject" ? "Please give a rejection reason." : "Please say what information is needed.");
    }
    const app = applicationService.get(approval.applicationId);
    const now = clock.nowIso();
    let event: "approved" | "rejected" | "info_requested" | "step_approved";
    db.transaction(() => {
      if (decision === "request_info") {
        db.prepare("UPDATE approvals SET status='info_requested', comment=?, decided_at=? WHERE id=?").run(comment, now, approvalId);
        db.prepare("UPDATE applications SET approval_stage=?, updated_at=? WHERE id=?").run(`Information requested by ${approver.name}`, now, app.id);
        addHistory(app.id, "info_requested", approver.id, comment);
        event = "info_requested";
        return;
      }
      if (decision === "reject") {
        db.prepare("UPDATE approvals SET status='rejected', comment=?, decided_at=? WHERE id=?").run(comment, now, approvalId);
        db.prepare("UPDATE approvals SET status='rejected', comment='Not reached (rejected earlier)' WHERE application_id=? AND status='waiting'").run(app.id);
        db.prepare("UPDATE applications SET status='rejected', approval_stage=?, updated_at=? WHERE id=?").run(`Rejected by ${approver.name}`, now, app.id);
        if (app.leaveType && app.days && leaveUsesBalance(app.leaveType)) employeeService.adjustBalance(app.employeeId, app.leaveType, { pending: -app.days });
        addHistory(app.id, "rejected", approver.id, comment);
        event = "rejected";
        return;
      }
      db.prepare("UPDATE approvals SET status='approved', comment=?, decided_at=? WHERE id=?").run(comment ?? null, now, approvalId);
      addHistory(app.id, "step_approved", approver.id, comment ?? `${labelRole(approval.approverRole)} approved`);
      const next = db.prepare("SELECT * FROM approvals WHERE application_id=? AND status='waiting' ORDER BY step LIMIT 1").get(app.id) as any;
      if (next) {
        db.prepare("UPDATE approvals SET status='pending', requested_at=? WHERE id=?").run(now, next.id);
        const total = (db.prepare("SELECT COUNT(*) n FROM approvals WHERE application_id=?").get(app.id) as any).n;
        const who = employeeService.find(next.approver_id);
        db.prepare("UPDATE applications SET approval_stage=?, updated_at=? WHERE id=?").run(`${labelRole(next.approver_role)} approval (${who?.name ?? next.approver_id}) - step ${next.step} of ${total}`, now, app.id);
        event = "step_approved";
      } else {
        db.prepare("UPDATE applications SET status='approved', approval_stage='Completed', updated_at=? WHERE id=?").run(now, app.id);
        if (app.leaveType && app.days && leaveUsesBalance(app.leaveType)) employeeService.adjustBalance(app.employeeId, app.leaveType, { pending: -app.days, used: app.days });
        addHistory(app.id, "approved", approver.id, "All approvals complete");
        event = "approved";
      }
    })();
    const updated = applicationService.get(app.id);
    applicationEvents.emit("changed", { application: updated, event: event!, approver, comment });
    return { application: updated, event: event! };
  },

  /** Employee answers an information request; the approval goes back to pending. */
  respondToInfoRequest(employee: Employee, idOrRef: string, information: string) {
    const app = applicationService.getForRequester(employee, idOrRef);
    if (app.employeeId !== employee.id) throw permissionError("Only the applicant can respond.");
    const db = getDb();
    const row = db.prepare("SELECT * FROM approvals WHERE application_id=? AND status='info_requested'").get(app.id) as any;
    if (!row) throw conflict(`No information request is open on ${app.reference}.`);
    const now = clock.nowIso();
    db.transaction(() => {
      const data = { ...app.data, additional_information: [app.data.additional_information, information].filter(Boolean).join("\n") };
      db.prepare("UPDATE applications SET data=?, updated_at=?, approval_stage=? WHERE id=?").run(JSON.stringify(data), now, `Back with ${employeeService.find(row.approver_id)?.name ?? "approver"} for review`, app.id);
      db.prepare("UPDATE approvals SET status='pending', requested_at=? WHERE id=?").run(now, row.id);
      addHistory(app.id, "info_provided", employee.id, information);
    })();
    const updated = applicationService.get(app.id);
    applicationEvents.emit("changed", { application: updated, event: "info_provided" });
    return updated;
  },
};

function leaveUsesBalance(type: string): boolean {
  return !!settingsService.get("leave_policy").types[type]?.requiresBalance;
}

export function labelRole(role: string): string {
  return ({ manager: "Manager", it_security: "IT Security", finance: "Finance", hr: "HR" } as Record<string, string>)[role] ?? role;
}
