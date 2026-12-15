import { beforeEach, describe, expect, it } from "vitest";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { freshDb, talk, ctxFor, executeTool, conversationService, settingsService, getDb, LEAVE_ONE_SHOT } from "./helpers.js";
import { pruneMessages } from "../server/agent/context.js";
import { redact } from "../server/observability/logger.js";
import { extractDates } from "../server/lib/dateParse.js";

beforeEach(() => freshDb());

describe("Harness controls", () => {
  it("blocks repeated identical tool calls (loop protection) and enforces the per-run tool limit", async () => {
    const conv = conversationService.create("E1001");
    const ctx = ctxFor("E1001", conv.id);
    expect((await executeTool(ctx, "calculate_leave_days", { start_date: "2026-12-14", end_date: "2026-12-15" })).ok).toBe(true);
    expect((await executeTool(ctx, "calculate_leave_days", { start_date: "2026-12-14", end_date: "2026-12-15" })).ok).toBe(true);
    expect((await executeTool(ctx, "calculate_leave_days", { start_date: "2026-12-14", end_date: "2026-12-15" })).blocked?.code).toBe("LOOP_DETECTED");
    settingsService.update("agent", { maxToolCallsPerRun: 3 });
    await executeTool(ctx, "list_form_templates", {});
    expect((await executeTool(ctx, "check_leave_policy", {})).blocked?.code).toBe("TOOL_LIMIT");
  });

  it("stops the agent at the maximum step count and still replies with the next question", async () => {
    settingsService.update("agent", { maxSteps: 1 });
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    expect(t.last.run!.status).toBe("aborted");
    expect(t.last.run!.error).toMatch(/Maximum of 1 agent steps/);
    expect(t.reply.length).toBeGreaterThan(10);
  });

  it("deduplicates a resent message with the same client id", async () => {
    const t = await talk("E1001", ["hello"]);
    const { chatService, emp } = await import("./helpers.js");
    await chatService.sendMessage(emp("E1001"), t.convId, { text: "I want to apply for leave", clientMessageId: "abc" });
    const dup = await chatService.sendMessage(emp("E1001"), t.convId, { text: "I want to apply for leave", clientMessageId: "abc" });
    expect(dup.duplicate).toBe(true);
    expect((getDb().prepare("SELECT COUNT(*) n FROM workflows WHERE conversation_id=?").get(t.convId) as { n: number }).n).toBe(1);
  });

  it("keeps only a bounded window of transcript and starts it at a user message", () => {
    const msgs: AgentMessage[] = [];
    for (let i = 0; i < 10; i++) {
      msgs.push({ role: "user", content: `u${i}`, timestamp: i } as AgentMessage);
      msgs.push({ role: "assistant", content: [{ type: "text", text: `a${i}` }], api: "x", provider: "x", model: "x", usage: {} as never, stopReason: "stop", timestamp: i } as AgentMessage);
    }
    const kept = pruneMessages(msgs, 5);
    expect(kept.length).toBeLessThanOrEqual(5);
    expect((kept[0] as { role: string }).role).toBe("user");
    expect(String((kept[0] as { content: string }).content)).toMatch(/Earlier conversation \(\d+ messages\) omitted/);
  });

  it("redacts sensitive values in logs", () => {
    const r = redact({ contact_during_leave: "+1 425 555 0100", fields: { emergency_contact: "Mom +1 206 555 7777", reason: "trip" }, email: "a.b@contoso-demo.com" }) as any;
    expect(r.contact_during_leave).toBe("•••• 0100");
    expect(r.fields.emergency_contact).toBe("Mom •••• 7777");
    expect(r.fields.reason).toBe("trip");
    expect(r.email).toBe("a***@contoso-demo.com");
  });

  it("records observable events for every run (no hidden reasoning)", async () => {
    const t = await talk("E1001", [LEAVE_ONE_SHOT]);
    const runId = t.last.run!.runId;
    const types = (getDb().prepare("SELECT event_type FROM execution_logs WHERE run_id=? ORDER BY id").all(runId) as Array<{ event_type: string }>).map((r) => r.event_type);
    expect(types[0]).toBe("agent_run_start");
    expect(types).toEqual(expect.arrayContaining(["llm_response", "tool_call", "tool_result", "workflow_started", "validation"]));
    expect(types[types.length - 1]).toBe("agent_run_end");
    const run = getDb().prepare("SELECT status, steps, tool_calls FROM agent_runs WHERE id=?").get(runId) as any;
    expect(run).toMatchObject({ status: "completed", tool_calls: 2 });
  });

  it("parses natural-language dates relative to today", () => {
    const d = (s: string) => extractDates(s, "2026-12-11").mentions.map((m) => m.date);
    expect(d("next Monday and Tuesday")).toEqual(["2026-12-14", "2026-12-15"]);
    expect(d("5 January")).toEqual(["2027-01-05"]);
    expect(extractDates("28 Dec to 3 Jan", "2026-12-11").mentions.map((m) => m.date)).toEqual(["2026-12-28", "2027-01-03"]);
  });
});
