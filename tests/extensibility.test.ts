import { beforeEach, describe, expect, it } from "vitest";
import { freshDb, talk, settingsService, LEAVE_ONE_SHOT } from "./helpers.js";
import { templateService } from "../server/services/templates.js";
import { calculateLeaveDays } from "../server/services/calendar.js";

beforeEach(() => freshDb());

const TRAINING = {
  id: "training_request",
  name: "Training Request",
  description: "Request approval for a course or conference.",
  category: "People",
  version: 1,
  permission: "forms.business",
  workflowType: "business",
  submission: { destination: "people.learning", referencePrefix: "TR" },
  intent: { keywords: ["training", "course", "conference"], examples: [] },
  fields: [
    { key: "course_name", label: "Course", type: "text", required: true, prompt: "Which course or conference is it?" },
    { key: "start_date", label: "Start date", type: "date", required: true, prompt: "When does it start?", validation: { notInPast: true } },
    { key: "cost", label: "Cost (USD)", type: "number", required: true, prompt: "How much does it cost in USD?" },
    { key: "justification", label: "Justification", type: "longtext", required: true, prompt: "How does it help your role?", validation: { minLength: 10 } },
  ],
  approvalRules: [{ id: "cost", when: { field: "cost", op: "gt", value: 1000 }, reason: "Training above USD 1,000 needs manager approval", approver: "manager" }],
};

describe("Extensibility through configuration", () => {
  it("28. a new form template added as configuration works end to end without code changes", async () => {
    expect(() => templateService.upsert({ ...TRAINING, fields: [] })).toThrow(/invalid/i);
    templateService.upsert(TRAINING);
    const t = await talk("E1001", ["I want to request a training course", "AWS Solutions Architect Associate", "2 February", "1500", "Needed to lead the cloud migration design work"]);
    const s = t.wf()!;
    expect(s.formId).toBe("training_request");
    expect(s.stage).toBe("awaiting_confirmation");
    expect(s.fields).toMatchObject({ course_name: "AWS Solutions Architect Associate", start_date: "2027-02-02", cost: 1500 });
    expect(s.approval.steps.map((x) => x.reason)).toEqual(["Training above USD 1,000 needs manager approval"]);
    const done = await talk("E1001", ["yes submit"], t.convId);
    expect(done.wf()!.reference).toMatch(/^TR-2026-/);
    expect(done.wf()!.stage).toBe("pending_approval");
  });

  it("29. changing a business rule in configuration changes behaviour", async () => {
    const before = await talk("E1001", [LEAVE_ONE_SHOT]);
    expect(before.wf()!.approval.required).toBe(false);
    const policy = settingsService.get("leave_policy");
    settingsService.update("leave_policy", { ...policy, approvalThresholdDays: 1 });
    const after = await talk("E1001", ["annual leave from 21 to 22 December for a family trip, reachable at +1 425 555 0100"]);
    expect(after.wf()!.approval.required).toBe(true);
    expect(after.wf()!.approval.steps[0].reason).toMatch(/longer than 1 working days/);
    // Holiday calendar is configuration too
    settingsService.update("holidays", [...settingsService.get("holidays"), { date: "2026-12-21", name: "Company day off" }]);
    expect(calculateLeaveDays("2026-12-21", "2026-12-22").workingDays).toBe(1);
    // Invalid configuration is rejected
    expect(() => settingsService.update("leave_policy", { ...policy, approvalThresholdDays: -1 })).toThrow(/Invalid/);
  });

  it("30. existing workflows keep working after configuration changes", async () => {
    templateService.upsert(TRAINING);
    settingsService.update("leave_policy", { ...settingsService.get("leave_policy"), emergencyContactRequiredOverDays: 10 });
    const leave = await talk("E1001", [LEAVE_ONE_SHOT, "yes submit"]);
    expect(leave.wf()!.stage).toBe("completed");
    const it = await talk("E1001", ["I want to request access to Jira", "read only", "I need to read sprint boards for reporting", "tomorrow", "permanent", "yes submit"]);
    expect(it.wf()!.reference).toMatch(/^ITA-/);
    const exp = await talk("E1001", ["I need to submit a business expense claim", "taxi on 9 December, $45.50", "Taxi to the Contoso client office for the quarterly review", "yes submit"]);
    expect(exp.wf()!.reference).toMatch(/^EXP-/);
    // Disabling a template removes it from the assistant
    templateService.setEnabled("training_request", false);
    const off = await talk("E1001", ["I want to request a training course"]);
    expect(off.wf()?.formId ?? null).not.toBe("training_request");
  });
});
