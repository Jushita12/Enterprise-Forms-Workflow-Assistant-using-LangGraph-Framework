import { beforeEach, describe, expect, it } from "vitest";
import { freshDb, talk, toolNames, emp, getDb, conversationService, employeeService, LEAVE_ONE_SHOT } from "./helpers.js";
import { approvalService, applicationService } from "../server/services/applications.js";
import { statusForStage } from "../server/workflow/state.js";

beforeEach(() => freshDb());

describe("Workflow orchestration", () => {
  it("13. routes each intent to the correct workflow or tool", async () => {
    const cases: Array<[string, string]> = [
      ["I want to apply for annual leave next Monday and Tuesday.", "leave_application"],
      ["I need to submit a business expense claim.", "expense_claim"],
      ["I want to request access to a company system.", "it_access_request"],
      ["I need to submit a business form.", "general_business_request"],
    ];
    for (const [text, form] of cases) {
      const t = await talk("E1001", [text]);
      expect(t.wf()?.formId, text).toBe(form);
    }
    const bal = await talk("E1001", ["Can you check my remaining leave balance?"]);
    expect(toolNames(bal.last)).toEqual(["get_leave_balance"]);
    expect(bal.wf()).toBeNull();
    const status = await talk("E1001", ["What's the status of my applications?"]);
    expect(toolNames(status.last)).toEqual(["list_employee_applications"]);
  });

  it("14. executes multiple backend tools in one turn and records each execution", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    expect(toolNames(t.last)).toEqual(["start_workflow", "update_form_fields"]);
    const submit = await talk("E1004", ["I need unpaid leave on 21 December because I'm moving house, reachable at +1 425 555 0104", "yes submit"]);
    expect(toolNames(submit.last)).toEqual(["submit_leave_application"]);
    const rows = getDb().prepare("SELECT tool_name, status FROM tool_executions WHERE conversation_id=? ORDER BY started_at").all(submit.convId) as Array<{ tool_name: string; status: string }>;
    expect(rows.map((r) => r.tool_name)).toEqual(["start_workflow", "update_form_fields", "submit_leave_application"]);
    expect(rows.every((r) => r.status === "success")).toBe(true);
    // Submission internally called the approval service: approval rows exist
    expect(applicationService.approvals(submit.wf()!.applicationId!)).toHaveLength(1);
  });

  it("15. pauses the workflow when approval is required", async () => {
    const t = await talk("E1004", ["I need unpaid leave on 21 December because I'm moving house, reachable at +1 425 555 0104", "yes, submit"]);
    const s = t.wf()!;
    expect(s.stage).toBe("pending_approval");
    expect(statusForStage(s.stage)).toBe("paused");
    const app = applicationService.get(s.applicationId!);
    expect(app.status).toBe("pending_approval");
    expect(app.approvalStage).toMatch(/Henry Park/);
    expect(t.reply).toMatch(/waiting for approval/);
  });

  it("16. resumes after approval without repeating side effects", async () => {
    // 5 working days of annual leave => above the 3-day threshold => manager approval
    const t = await talk("E1001", ["annual leave from 4 to 8 January for a family trip, reachable at +1 425 555 0100", "yes submit"]);
    const s = t.wf()!;
    expect(s.stage).toBe("pending_approval");
    const balBefore = employeeService.balancesSync("E1001").find((b) => b.leaveType === "annual")!;
    expect(balBefore.pending).toBe(5);
    const [pending] = approvalService.listForApprover("M2001", "pending").filter((x) => x.application.id === s.applicationId);
    approvalService.decide(emp("M2001"), pending.approval.id, "approve", "Have fun");
    const after = t.wf()!;
    expect(after.stage).toBe("completed");
    const bal = employeeService.balancesSync("E1001").find((b) => b.leaveType === "annual")!;
    expect(bal.pending).toBe(0);
    expect(bal.used).toBe(balBefore.used + 5);
    const msgs = conversationService.messages(t.convId);
    expect(msgs[msgs.length - 1].content).toMatch(/approved by Grace Lim/);
    // A second decision is rejected: no double deduction
    expect(() => approvalService.decide(emp("M2001"), pending.approval.id, "approve")).toThrow(/already approved/);
    expect(employeeService.balancesSync("E1001").find((b) => b.leaveType === "annual")!.used).toBe(bal.used);
  });

  it("16b. multi-step approval chain resumes step by step (probation employee)", async () => {
    const t = await talk("E1003", ["annual leave on 21 December for a family event, reachable at +1 425 555 0103", "yes submit"]);
    const appId = t.wf()!.applicationId!;
    const m = approvalService.listForApprover("M2002", "pending").find((x) => x.application.id === appId)!;
    expect(approvalService.decide(emp("M2002"), m.approval.id, "approve").event).toBe("step_approved");
    expect(t.wf()!.stage).toBe("pending_approval");
    const h = approvalService.listForApprover("A9001", "pending").find((x) => x.application.id === appId)!;
    expect(approvalService.decide(emp("A9001"), h.approval.id, "approve").event).toBe("approved");
    expect(t.wf()!.stage).toBe("completed");
  });

  it("17. rejection updates the workflow and releases reserved balance", async () => {
    const t = await talk("E1001", ["annual leave from 4 to 8 January for a family trip, reachable at +1 425 555 0100", "yes submit"]);
    const appId = t.wf()!.applicationId!;
    const p = approvalService.listForApprover("M2001", "pending").find((x) => x.application.id === appId)!;
    expect(() => approvalService.decide(emp("M2001"), p.approval.id, "reject")).toThrow(/rejection reason/);
    approvalService.decide(emp("M2001"), p.approval.id, "reject", "Release week, please pick other dates");
    expect(t.wf()!.stage).toBe("rejected");
    expect(applicationService.get(appId).status).toBe("rejected");
    expect(employeeService.balancesSync("E1001").find((b) => b.leaveType === "annual")!.pending).toBe(0);
    const msgs = conversationService.messages(t.convId);
    expect(msgs[msgs.length - 1].content).toMatch(/rejected by Grace Lim.*Release week/);
  });

  it("17b. approver can request more information and the employee replies in chat", async () => {
    const t = await talk("E1004", ["I need unpaid leave on 21 December because I'm moving house, reachable at +1 425 555 0104", "yes submit"]);
    const appId = t.wf()!.applicationId!;
    const p = approvalService.listForApprover("M2002", "pending").find((x) => x.application.id === appId)!;
    approvalService.decide(emp("M2002"), p.approval.id, "request_info", "Is the move date fixed?");
    expect(t.wf()!.stage).toBe("info_requested");
    const r = await talk("E1004", ["Yes, the movers are booked for that day"], t.convId);
    expect(toolNames(r.last)).toEqual(["provide_additional_info"]);
    expect(r.wf()!.stage).toBe("pending_approval");
    expect(applicationService.approvals(appId)[0].status).toBe("pending");
  });
});
