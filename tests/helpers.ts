process.env.AGENT_MODE = "demo";
process.env.DATABASE_PATH = ":memory:";
process.env.DEMO_TODAY = "2026-12-11";

import { initDatabase, resetDatabase, getDb } from "../server/db/database.js";
import { clock } from "../server/lib/clock.js";
import { settingsService } from "../server/services/settings.js";
import { resetSimulationCounters } from "../server/services/simulation.js";
import { employeeService } from "../server/services/employees.js";
import { conversationService } from "../server/services/conversations.js";
import { chatService } from "../server/harness/chat.js";
import { workflowEngine } from "../server/workflow/engine.js";
import { executeTool } from "../server/harness/executor.js";
import type { ToolContext } from "../server/harness/types.js";

let initialised = false;

/** Fresh, isolated database with demo data and deterministic demo model. Today is fixed to Fri 11 Dec 2026. */
export function freshDb() {
  clock.setToday("2026-12-11");
  if (!initialised) {
    initDatabase(":memory:");
    initialised = true;
  } else resetDatabase();
  settingsService.update("agent", { mode: "demo" });
  resetSimulationCounters();
}

export const emp = (id: string) => employeeService.get(id);

/** Start a conversation and send messages; returns the conversation id and the last response. */
export async function talk(employeeId: string, messages: string[], conversationId?: string) {
  const e = emp(employeeId);
  const convId = conversationId ?? conversationService.create(e.id).id;
  let last: Awaited<ReturnType<typeof chatService.sendMessage>> | undefined;
  const replies: string[] = [];
  for (const text of messages) {
    last = await chatService.sendMessage(e, convId, { text });
    replies.push(last.messages[last.messages.length - 1].content);
  }
  return { convId, last: last!, replies, reply: replies[replies.length - 1], wf: () => workflowEngine.activeForConversation(convId) };
}

export function ctxFor(employeeId: string, conversationId: string): ToolContext {
  return {
    employee: emp(employeeId),
    conversationId,
    runId: null,
    stats: { steps: 0, toolCalls: 0, signatures: new Map(), retries: 0 },
    getWorkflow: () => workflowEngine.activeForConversation(conversationId),
  };
}

export { executeTool, getDb, chatService, workflowEngine, settingsService, conversationService, employeeService };

export function toolNames(res: { run?: { events: Array<{ tool?: string; type: string }> } }) {
  return [...new Set((res.run?.events ?? []).filter((e) => e.tool && e.type !== "tool_start").map((e) => e.tool!))];
}

export function appCount(employeeId: string, where = "status NOT IN ('draft','awaiting_confirmation','cancelled')") {
  return (getDb().prepare(`SELECT COUNT(*) n FROM applications WHERE employee_id=? AND ${where} AND id NOT LIKE 'app_seed_%'`).get(employeeId) as { n: number }).n;
}

export const LEAVE_ONE_SHOT = "I want to apply for annual leave from 15 to 17 December because of a family trip, reachable at +1 425 555 0100";
