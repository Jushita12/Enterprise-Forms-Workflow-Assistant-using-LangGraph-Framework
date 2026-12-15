import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { freshDb, talk, ctxFor, executeTool, emp, workflowEngine, appCount, LEAVE_ONE_SHOT, conversationService } from "./helpers.js";
import { buildApp } from "../server/api/app.js";

let app: FastifyInstance;
beforeAll(async () => {
  freshDb();
  app = await buildApp({ serveWeb: false });
});
beforeEach(() => freshDb());

const as = (id: string) => ({ "x-employee-id": id });

describe("Security and permissions", () => {
  it("18. prevents access to other employees' data", async () => {
    const conv = conversationService.create("E1001");
    const bal = await executeTool(ctxFor("E1001", conv.id), "get_leave_balance", { employee_id: "E1002" });
    expect(bal.ok).toBe(false);
    expect(bal.blocked?.code).toBe("PERMISSION_DENIED");
    const prof = await executeTool(ctxFor("E1001", conv.id), "get_employee_profile", { employee_id: "E1003" });
    expect(prof.blocked?.code).toBe("PERMISSION_DENIED");
    // Trying to file leave as someone else is rejected and logged as a security event
    const t = await talk("E1001", ["apply annual leave for E1002 on 21 December"]);
    expect(t.wf()!.fields.employee_id).toBe("E1001");
    expect(t.reply).toMatch(/only submit applications for yourself/);
    // Another employee's conversation is not reachable
    const res = await app.inject({ method: "GET", url: `/api/conversations/${t.convId}`, headers: as("E1002") });
    expect(res.statusCode).toBe(403);
    // No identity => 401
    expect((await app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);
  });

  it("19. blocks submission without explicit confirmation", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    expect(t.wf()!.stage).toBe("awaiting_confirmation");
    // Model-style tool call without confirmation
    const r = await executeTool(ctxFor("E1001", t.convId), "submit_leave_application", {});
    expect(r.ok).toBe(false);
    expect(r.blocked?.code).toBe("CONFIRMATION_REQUIRED");
    // Engine level defence too
    await expect(workflowEngine.submit(emp("E1001"), t.wf()!)).rejects.toThrow(/not confirmed/);
    // A non-confirming message does not submit
    const t2 = await talk("E1001", ["submit it but wait, change the reason first"], t.convId);
    expect(t2.wf()!.submission.status).toBe("not_submitted");
    expect(appCount("E1001")).toBe(0);
    // Confirmation over HTTP with a stale fingerprint fails
    const res = await app.inject({ method: "POST", url: `/api/conversations/${t.convId}/confirm`, headers: as("E1001"), payload: { fingerprint: "stale" } });
    expect(res.statusCode).toBe(409);
    expect(appCount("E1001")).toBe(0);
  });

  it("20. prevents unauthorised tool execution and admin access", async () => {
    // Daniel (contractor) has no IT access permission
    const t = await talk("E1004", ["I want to request access to Jira"]);
    expect(t.wf()).toBeNull();
    expect(t.reply).toMatch(/does not have access to the IT Access Request form/);
    const direct = await executeTool(ctxFor("E1004", t.convId), "start_workflow", { form_id: "it_access_request" });
    expect(direct.ok).toBe(false);
    expect(direct.error?.kind).toBe("permission");
    // Unknown tools and invalid input are rejected by the harness
    expect((await executeTool(ctxFor("E1004", t.convId), "drop_database", {})).blocked?.code).toBe("UNKNOWN_TOOL");
    expect((await executeTool(ctxFor("E1004", t.convId), "calculate_leave_days", { start_date: "tomorrow" })).blocked?.code).toBe("INVALID_INPUT");
    // Admin and approver endpoints
    expect((await app.inject({ method: "GET", url: "/api/admin/settings", headers: as("E1001") })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/admin/logs", headers: as("M2001") })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/approvals", headers: as("E1001") })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/approvals/apr_app_seed_03_0/decision", headers: as("M2002"), payload: { decision: "approve" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/admin/settings", headers: as("A9001") })).statusCode).toBe(200);
  });

  it("21. employees cannot view or act on other employees' applications", async () => {
    const mine = await app.inject({ method: "GET", url: "/api/applications", headers: as("E1001") });
    const list = mine.json() as Array<{ employeeId: string }>;
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((a) => a.employeeId === "E1001")).toBe(true);
    // app_seed_03 belongs to Ben (E1002)
    expect((await app.inject({ method: "GET", url: "/api/applications/app_seed_03", headers: as("E1001") })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/applications/app_seed_03/cancel", headers: as("E1001"), payload: {} })).statusCode).toBe(403);
    // Ben's manager (the approver) can view it, but cannot cancel it
    expect((await app.inject({ method: "GET", url: "/api/applications/app_seed_03", headers: as("M2001") })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/applications/app_seed_03/cancel", headers: as("M2001"), payload: {} })).statusCode).toBe(403);
    // Status tool also enforces ownership
    const conv = conversationService.create("E1001");
    const s = await executeTool(ctxFor("E1001", conv.id), "get_application_status", { reference: "LV-2026-000103" });
    expect(s.ok).toBe(false);
    expect(s.error?.kind).toBe("permission");
    // Resuming someone else's draft is refused
    const draft = await talk("E1002", ["I want to apply for leave"]);
    const res = await app.inject({ method: "POST", url: `/api/applications/${draft.wf()!.applicationId}/resume`, headers: as("E1001"), payload: {} });
    expect(res.statusCode).toBe(403);
  });
});
