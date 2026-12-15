import { beforeEach, describe, expect, it } from "vitest";
import { freshDb, talk, chatService, emp, LEAVE_ONE_SHOT, workflowEngine } from "./helpers.js";
import { calculateLeaveDays } from "../server/services/calendar.js";

beforeEach(() => freshDb());

describe("Functional: leave applications", () => {
  it("1. completes a leave application from a single message", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    const s = t.wf()!;
    expect(s.stage).toBe("awaiting_confirmation");
    expect(s.fields).toMatchObject({ leave_type: "annual", start_date: "2026-12-15", end_date: "2026-12-17", number_of_days: 3, reason: "A family trip", contact_during_leave: "+1 425 555 0100" });
    expect(t.reply).toMatch(/Shall I submit it\?/);
    const done = await talk("E1001", ["yes, submit"], t.convId);
    expect(done.wf()!.stage).toBe("completed");
    expect(done.wf()!.reference).toMatch(/^LV-2026-\d{6}$/);
  });

  it("2. completes a leave application over several messages without re-asking answered questions", async () => {
    const t = await talk("E1001", ["I want to apply for leave.", "Annual leave.", "15 December to 17 December.", "Family trip to Penang", "+1 425 555 1234"]);
    expect(t.replies[0]).toMatch(/What type of leave/);
    expect(t.replies[1]).toMatch(/What dates/);
    expect(t.replies[2]).toMatch(/reason/);
    expect(t.replies[3]).toMatch(/reach you/);
    expect(t.replies.slice(2).some((r) => /What type of leave/.test(r))).toBe(false);
    expect(t.wf()!.stage).toBe("awaiting_confirmation");
    expect(t.wf()!.fields.reason).toBe("Family trip to Penang");
  });

  it("3. detects missing information and asks for it", async () => {
    const t = await talk("E1001", ["I need some time off"]);
    const s = t.wf()!;
    expect(s.missingFields).toEqual(expect.arrayContaining(["leave_type", "start_date", "end_date", "reason", "contact_during_leave"]));
    expect(s.pendingField).toBe("leave_type");
    expect(t.reply).toMatch(/What type of leave/);
  });

  it("4. corrects previously entered dates and recalculates days", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT, "change the end date to 18 December"]);
    expect(t.wf()!.fields.end_date).toBe("2026-12-18");
    expect(t.wf()!.fields.number_of_days).toBe(4);
    const t2 = await talk("E1001", ["actually make it 21 to 22 December"], t.convId);
    expect(t2.wf()!.fields).toMatchObject({ start_date: "2026-12-21", end_date: "2026-12-22", number_of_days: 2 });
  });

  it("5. changes leave type and applies the new type's rules", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT, "actually change it to sick leave"]);
    const s = t.wf()!;
    expect(s.fields.leave_type).toBe("sick");
    // Sick leave over 2 days needs a supporting document (configured policy)
    expect(s.missingFields).toContain("supporting_attachment");
    expect(s.stage).toBe("form_collection");
  });

  it("6. calculates leave days excluding weekends and public holidays", async () => {
    // 24 Dec (Christmas Eve) and 25 Dec are holidays, 26-27 Dec weekend => only Mon 28 Dec counts
    expect(calculateLeaveDays("2026-12-24", "2026-12-28").workingDays).toBe(1);
    expect(calculateLeaveDays("2026-12-14", "2026-12-18").workingDays).toBe(5);
    const t = await talk("E1001", ["annual leave 24 to 28 December for the holidays, contact me at +1 425 555 0100"]);
    expect(t.wf()!.fields.number_of_days).toBe(1);
    expect(t.wf()!.warnings.some((w) => w.code === "HOLIDAYS_EXCLUDED")).toBe(true);
  });

  it("7. detects insufficient leave balance", async () => {
    // Ben Carter has 1.5 days of annual leave left
    const t = await talk("E1002", ["I want annual leave from 15 to 17 December because of a family event, reachable at +1 425 555 0102"]);
    const s = t.wf()!;
    expect(s.validationErrors.map((e) => e.code)).toContain("INSUFFICIENT_BALANCE");
    expect(s.stage).toBe("validation");
    expect(t.reply).toMatch(/1\.5 days of annual leave available/);
    expect(workflowEngine.view(s).canConfirm).toBe(false);
  });

  it("8. detects overlapping leave requests", async () => {
    const first = await talk("E1001", [LEAVE_ONE_SHOT, "yes, submit"]);
    expect(first.wf()!.stage).toBe("completed");
    const t = await talk("E1001", ["annual leave on 16 December for a dentist visit, reachable at +1 425 555 0100"]);
    expect(t.wf()!.validationErrors.map((e) => e.code)).toContain("OVERLAP");
    expect(t.reply).toMatch(/overlap/i);
  });
});

describe("Functional: business forms", () => {
  it("9. completes an IT access request", async () => {
    const t = await talk("E1001", [
      "I want to request access to Jira",
      "standard",
      "I need to track sprint work for the payments team",
      "tomorrow",
      "permanent",
    ]);
    expect(t.wf()!.stage).toBe("awaiting_confirmation");
    expect(t.wf()!.fields).toMatchObject({ system: "jira", access_level: "standard", access_duration: "permanent", department: "Engineering" });
    const done = await talk("E1001", ["yes, submit"], t.convId);
    expect(done.wf()!.reference).toMatch(/^ITA-/);
    expect(done.wf()!.stage).toBe("completed");
  });

  it("10. completes a general business request", async () => {
    const t = await talk("E1003", [
      "I need to submit a business form",
      "Team offsite catering",
      "facilities",
      "Catering for 12 people at the January planning offsite",
      "Planning session needs a working lunch",
      "low",
      "20 January",
    ]);
    const s = t.wf()!;
    expect(s.formId).toBe("general_business_request");
    expect(s.stage).toBe("awaiting_confirmation");
    // Chloe is on probation: every request needs manager + HR approval
    expect(s.approval.steps.map((x) => x.approverRole)).toEqual(["manager", "hr"]);
  });

  it("11. asks conditional follow-up questions", async () => {
    const it1 = await talk("E1001", ["I need admin access to AWS from tomorrow until 31 January for the cloud migration project next quarter"]);
    expect(it1.wf()!.missingFields).toContain("admin_justification");
    expect(it1.reply).toMatch(/Administrator access needs extra justification/);
    expect(it1.wf()!.requiredFields).toContain("expiry_date");
    expect(it1.wf()!.approval.steps.map((s) => s.approverRole)).toEqual(["manager", "it_security"]);

    const br = await talk("E1001", ["I need to submit a business form", "New chairs", "procurement", "Six ergonomic chairs for QA", "Reduce back strain complaints", "high"]);
    expect(br.wf()!.requiredFields).toEqual(expect.arrayContaining(["priority_explanation", "estimated_cost", "vendor_name"]));
    expect(br.reply).toMatch(/Why is this urgent/);

    const exp = await talk("E1001", ["I need to submit a business expense claim", "taxi on 9 December, $85"]);
    expect(exp.wf()!.requiredFields).toContain("receipt");
  });

  it("12. lets the employee edit a completed form before confirmation, invalidating the old confirmation", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    const before = t.wf()!;
    const fp = before.confirmation.fingerprint;
    const r = chatService.editFields(emp("E1001"), before.workflowId, { reason: "Family trip to Langkawi" });
    expect(r.workflow.fields.find((f) => f.key === "reason")!.value).toBe("Family trip to Langkawi");
    expect(r.workflow.confirmation.fingerprint).not.toBe(fp);
    await expect(chatService.confirmAndSubmit(emp("E1001"), t.convId, fp)).rejects.toThrow(/changed since you reviewed/);
    const ok = await chatService.confirmAndSubmit(emp("E1001"), t.convId, r.workflow.confirmation.fingerprint);
    expect(ok.workflow!.stage).toBe("completed");
  });
});
