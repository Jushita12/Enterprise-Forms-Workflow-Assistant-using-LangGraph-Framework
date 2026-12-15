import { beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { freshDb, talk, emp, getDb, settingsService, chatService, appCount, LEAVE_ONE_SHOT, toolNames, workflowEngine } from "./helpers.js";
import { initDatabase } from "../server/db/database.js";
import { agentRuntime } from "../server/agent/runtime.js";
import { applicationService } from "../server/services/applications.js";
import { computeWorkflowMetrics } from "../server/workflow/metrics.js";
import { resetSimulationCounters } from "../server/services/simulation.js";

beforeEach(() => freshDb());

function simulate(patch: Record<string, unknown>) {
  settingsService.update("simulation", { enabled: true, probability: 1, slowResponseMs: 0, ...patch });
  resetSimulationCounters();
}

describe("State, persistence and recovery", () => {
  it("22. saves an incomplete application as a draft", async () => {
    const t = await talk("E1001", ["I want to apply for annual leave from 15 to 17 December", "save it as a draft"]);
    expect(toolNames(t.last)).toEqual(["save_draft"]);
    const app = applicationService.get(t.wf()!.applicationId!);
    expect(app.status).toBe("draft");
    expect(app.data).toMatchObject({ leave_type: "annual", start_date: "2026-12-15", end_date: "2026-12-17" });
    expect(t.reply).toMatch(/Saved as draft DRAFT-/);
  });

  it("23. resumes an existing draft in a new conversation from the right step", async () => {
    const first = await talk("E1001", ["I want to apply for annual leave from 15 to 17 December", "Family trip to Penang"]);
    expect(first.wf()!.pendingField).toBe("contact_during_leave");
    const later = await talk("E1001", ["I started a leave application yesterday. Can I continue it?"]);
    expect(toolNames(later.last)).toEqual(["get_draft", "resume_draft"]);
    const s = later.wf()!;
    expect(s.workflowId).toBe(first.wf()!.workflowId);
    expect(s.fields).toMatchObject({ leave_type: "annual", reason: "Family trip to Penang" });
    expect(later.reply).toMatch(/restored your HR Leave Application/);
    expect(later.reply).toMatch(/reach you during your leave/);
    const done = await talk("E1001", ["+1 425 555 0100", "yes submit"], later.convId);
    expect(done.wf()!.stage).toBe("completed");
  });

  it("24. restores the workflow after an interruption (server restart)", async () => {
    const file = path.join(os.tmpdir(), `efa-restart-${Date.now()}.db`);
    initDatabase(file);
    settingsService.update("agent", { mode: "demo" });
    try {
      const t = await talk("E1001", ["I want to apply for annual leave from 15 to 17 December", "Family trip"]);
      const wfId = t.wf()!.workflowId;
      // Simulate a crash: drop the in-memory Pi session and reopen the database from disk
      agentRuntime.drop(t.convId);
      initDatabase(file);
      const s = workflowEngine.activeForConversation(t.convId)!;
      expect(s.workflowId).toBe(wfId);
      expect(s.fields).toMatchObject({ leave_type: "annual", reason: "Family trip" });
      const next = await talk("E1001", ["+1 425 555 0100"], t.convId);
      expect(next.wf()!.stage).toBe("awaiting_confirmation");
    } finally {
      initDatabase(":memory:");
      for (const s of ["", "-wal", "-shm"]) fs.rmSync(file + s, { force: true });
    }
  });

  it("25. recovers from a transient backend timeout by retrying", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    simulate({ failureType: "timeout", target: "submission", maxConsecutiveFailures: 1 });
    const r = await talk("E1001", ["yes, submit"], t.convId);
    expect(r.wf()!.stage).toBe("completed");
    const exec = getDb().prepare("SELECT attempts, status FROM tool_executions WHERE tool_name='submit_leave_application' AND conversation_id=?").get(t.convId) as { attempts: number; status: string };
    expect(exec).toMatchObject({ attempts: 2, status: "success" });
    expect(computeWorkflowMetrics(r.wf()!).recoveryStatus).toBe("recovered");
    expect(appCount("E1001")).toBe(1);
  });

  it("26. never creates a duplicate when the submission timed out after the backend processed it", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    simulate({ failureType: "timeout_after_success", maxConsecutiveFailures: 0 });
    const r = await talk("E1001", ["yes, submit"], t.convId);
    expect(r.wf()!.submission.status).toBe("submitted");
    expect(r.reply).toMatch(/did go through, so I didn't send it twice/);
    expect(appCount("E1001")).toBe(1);
    // A further explicit submit attempt is blocked as a duplicate
    const again = await chatService.confirmAndSubmit(emp("E1001"), t.convId, null).catch((e: Error) => e);
    expect(again).toBeInstanceOf(Error);
    expect(appCount("E1001")).toBe(1);
    // Balance was only deducted once
    const bal = getDb().prepare("SELECT used FROM leave_balances WHERE employee_id='E1001' AND leave_type='annual'").get() as { used: number };
    expect(bal.used).toBe(4 + 3);
  });

  it("27. preserves form state when submission fails, then succeeds on retry", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    const fieldsBefore = { ...t.wf()!.fields };
    simulate({ failureType: "unavailable", target: "submission", maxConsecutiveFailures: 0 });
    const failed = await talk("E1001", ["yes, submit"], t.convId);
    expect(failed.wf()!.stage).toBe("failed");
    expect(failed.wf()!.fields).toEqual(fieldsBefore);
    expect(failed.reply).toMatch(/couldn't submit it.*Nothing was lost/);
    expect(appCount("E1001")).toBe(0);
    // Validation errors are not retried; transient ones are (3 attempts = retryLimit 2 + 1)
    const exec = getDb().prepare("SELECT attempts, status FROM tool_executions WHERE tool_name='submit_leave_application'").get() as { attempts: number; status: string };
    expect(exec).toMatchObject({ attempts: 3, status: "error" });
    settingsService.update("simulation", { enabled: false });
    const retried = await talk("E1001", ["retry"], t.convId);
    expect(retried.wf()!.stage).toBe("completed");
    expect(appCount("E1001")).toBe(1);
  });

  it("27b. approval service outage: submission is kept and approval can be re-requested", async () => {
    simulate({ failureType: "approval_unavailable", maxConsecutiveFailures: 0 });
    const t = await talk("E1004", ["I need unpaid leave on 21 December because I'm moving house, reachable at +1 425 555 0104", "yes submit"]);
    const s = t.wf()!;
    expect(s.stage).toBe("pending_approval");
    expect(s.approval.requested).toBe(false);
    expect(t.reply).toMatch(/approval service didn't respond/);
    settingsService.update("simulation", { enabled: false });
    const r = await talk("E1004", ["please resend approval"], t.convId);
    expect(toolNames(r.last)).toEqual(["request_manager_approval"]);
    expect(r.wf()!.approval.requested).toBe(true);
    expect(applicationService.approvals(s.applicationId!)).toHaveLength(1);
  });

  it("27c. simulated slow backend beyond the tool timeout is handled as a timeout", async () => {
    settingsService.update("agent", { toolTimeoutMs: 300, retryLimit: 0 });
    simulate({ failureType: "timeout", target: "leave_balance", probability: 0, slowResponseMs: 600 });
    const t = await talk("E1001", ["what's my leave balance?"]);
    expect(t.reply).toMatch(/timed out/);
    const exec = getDb().prepare("SELECT status FROM tool_executions WHERE tool_name='get_leave_balance'").get() as { status: string };
    expect(exec.status).toBe("timeout");
  });
});
