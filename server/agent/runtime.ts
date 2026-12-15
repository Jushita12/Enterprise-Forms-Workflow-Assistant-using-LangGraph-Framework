import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@mariozechner/pi-agent-core";
import { getEnvApiKey, getModel, registerFauxProvider, streamSimple, type AssistantMessage, type FauxProviderRegistration, type KnownProvider, type Model, type TSchema } from "@mariozechner/pi-ai";
import { z } from "zod";
import { getDb } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { newId } from "../lib/ids.js";
import { logEvent } from "../observability/logger.js";
import { settingsService } from "../services/settings.js";
import type { Employee } from "../services/employees.js";
import { conversationService } from "../services/conversations.js";
import { workflowEngine } from "../workflow/engine.js";
import { TOOLS } from "../tools/definitions.js";
import { executeTool, preflight } from "../harness/executor.js";
import type { RunStats, ToolContext } from "../harness/types.js";
import { buildSystemPrompt, convertToLlm, pruneMessages } from "./context.js";
import { demoResponder } from "./demo/policy.js";

/**
 * Application-level interface around Pi Agent Core. Business logic never touches Pi types:
 * the chat service calls `runtime.run()` and gets a plain result back.
 */

export interface RunEvent {
  type: "tool_start" | "tool_end" | "tool_blocked" | "llm_turn" | "limit" | "error";
  tool?: string;
  label?: string;
  status?: "success" | "error" | "blocked";
  detail?: string;
  durationMs?: number;
  at: string;
}

export interface RunResult {
  runId: string;
  reply: string;
  events: RunEvent[];
  steps: number;
  toolCalls: number;
  retries: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  mode: "demo" | "llm";
  model: string;
  status: "completed" | "failed" | "aborted";
  error?: string;
}

export interface ModelInfo {
  mode: "demo" | "llm";
  provider: string;
  model: string;
  label: string;
  reason?: string;
}

let faux: FauxProviderRegistration | undefined;
function demoModel(): Model<string> {
  if (!faux) {
    faux = registerFauxProvider({ provider: "demo", models: [{ id: "deterministic-demo", name: "Deterministic demo model" }], tokensPerSecond: 1_000_000 });
  }
  // Each LLM call consumes one queued response; every response is the same deterministic factory.
  faux.setResponses(Array.from({ length: 200 }, () => (context) => demoResponder(context)));
  return faux.getModel();
}

export function resolveModel(): { model: Model<any>; info: ModelInfo } {
  const s = settingsService.get("agent");
  const key = getEnvApiKey(s.provider);
  if (s.mode === "demo" || (s.mode === "auto" && !key)) {
    return {
      model: demoModel(),
      info: { mode: "demo", provider: "demo", model: "deterministic-demo", label: "Demo mode (deterministic, no API key)", reason: s.mode === "demo" ? "Demo mode selected in settings" : `No API key found for '${s.provider}'` },
    };
  }
  let model: Model<any> | undefined;
  try {
    model = getModel(s.provider as KnownProvider, s.model as never);
  } catch {
    model = undefined;
  }
  if (!model) {
    if (s.mode === "llm") throw new Error(`Model '${s.provider}/${s.model}' is not known to @mariozechner/pi-ai.`);
    return { model: demoModel(), info: { mode: "demo", provider: "demo", model: "deterministic-demo", label: "Demo mode (fallback)", reason: `Unknown model ${s.provider}/${s.model}` } };
  }
  if (!key && s.mode === "llm") throw new Error(`No API key configured for provider '${s.provider}'.`);
  return { model, info: { mode: "llm", provider: s.provider, model: s.model, label: `${s.provider} / ${s.model}` } };
}

const toJsonSchema = (schema: z.ZodTypeAny) => {
  const js = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  delete js.$schema;
  return js as unknown as TSchema;
};

/** Expose harness tools to Pi. Pi validates arguments; our executor does governance, retries and auditing. */
function toAgentTools(ctx: ToolContext, events: RunEvent[]): AgentTool<any>[] {
  return TOOLS.map((def) => ({
    name: def.name,
    label: def.label,
    description: def.description,
    parameters: toJsonSchema(def.input),
    executionMode: "sequential",
    execute: async (toolCallId: string, params: unknown) => {
      const r = await executeTool(ctx, def.name, params, toolCallId);
      events.push({ type: r.ok ? "tool_end" : r.blocked ? "tool_blocked" : "tool_end", tool: def.name, label: def.label, status: r.ok ? "success" : r.blocked ? "blocked" : "error", detail: r.ok ? r.output!.summary : r.blocked?.reason ?? r.error?.message, durationMs: r.durationMs, at: clock.nowIso() });
      if (!r.ok) throw new Error(r.blocked ? `[${r.blocked.code}] ${r.blocked.reason}` : r.error?.message ?? "Tool failed");
      return {
        content: [{ type: "text" as const, text: `${r.output!.summary}\n<result>${JSON.stringify(r.output!.data)}</result>` }],
        details: { attempts: r.attempts, data: r.output!.data },
      };
    },
  }));
}

class AgentRuntime {
  private sessions = new Map<string, { agent: Agent; lastUsed: number }>();

  /** Pi Agent per conversation; rebuilt from the persisted transcript after a restart. */
  private session(conversationId: string, model: Model<any>): Agent {
    const existing = this.sessions.get(conversationId);
    if (existing) {
      existing.lastUsed = Date.now();
      existing.agent.state.model = model;
      return existing.agent;
    }
    const settings = settingsService.get("agent");
    const agent = new Agent({
      initialState: { systemPrompt: "", model, thinkingLevel: "off", tools: [], messages: conversationService.getAgentMessages(conversationId) },
      convertToLlm,
      transformContext: async (messages) => pruneMessages(messages, settingsService.get("agent").contextMessages),
      streamFn: (m, context, options) => streamSimple(m, context, { ...options, temperature: settingsService.get("agent").temperature }),
      getApiKey: (provider) => getEnvApiKey(provider),
      toolExecution: "sequential",
      sessionId: conversationId,
    });
    void settings;
    this.sessions.set(conversationId, { agent, lastUsed: Date.now() });
    if (this.sessions.size > 200) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      this.sessions.delete(oldest[0]);
    }
    return agent;
  }

  drop(conversationId: string) {
    this.sessions.get(conversationId)?.agent.abort();
    this.sessions.delete(conversationId);
  }

  modelInfo(): ModelInfo {
    try {
      return resolveModel().info;
    } catch (e) {
      return { mode: "llm", provider: settingsService.get("agent").provider, model: settingsService.get("agent").model, label: "Misconfigured", reason: (e as Error).message };
    }
  }

  async run(input: { conversationId: string; employee: Employee; text: string }): Promise<RunResult> {
    const settings = settingsService.get("agent");
    const runId = newId("run");
    const t0 = Date.now();
    const events: RunEvent[] = [];
    const stats: RunStats = { steps: 0, toolCalls: 0, signatures: new Map(), retries: 0 };
    const ctx: ToolContext = {
      employee: input.employee,
      conversationId: input.conversationId,
      runId,
      stats,
      getWorkflow: () => workflowEngine.activeForConversation(input.conversationId),
    };
    let model: Model<any>;
    let info: ModelInfo;
    try {
      ({ model, info } = resolveModel());
    } catch (e) {
      const msg = (e as Error).message;
      logEvent({ runId, conversationId: input.conversationId, employeeId: input.employee.id, eventType: "agent_error", status: "error", error: msg });
      return { runId, reply: "", events, steps: 0, toolCalls: 0, retries: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, mode: "llm", model: settings.model, status: "failed", error: msg };
    }
    const wfAtStart = ctx.getWorkflow();
    getDb()
      .prepare("INSERT INTO agent_runs (id,conversation_id,workflow_id,employee_id,mode,model,status,started_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(runId, input.conversationId, wfAtStart?.workflowId ?? null, input.employee.id, info.mode, info.label, "running", clock.nowIso());
    logEvent({ runId, conversationId: input.conversationId, workflowId: wfAtStart?.workflowId, employeeId: input.employee.id, stage: wfAtStart?.stage, eventType: "agent_run_start", status: "started", data: { model: info.label } });

    const agent = this.session(input.conversationId, model);
    agent.state.systemPrompt = buildSystemPrompt(input.employee, wfAtStart);
    agent.state.tools = toAgentTools(ctx, events);
    agent.beforeToolCall = async ({ toolCall, args }) => {
      const pre = preflight(ctx, toolCall.name, args);
      if (!pre.ok) {
        events.push({ type: "tool_blocked", tool: toolCall.name, status: "blocked", detail: pre.reason, at: clock.nowIso() });
        logEvent({ runId, conversationId: input.conversationId, workflowId: ctx.getWorkflow()?.workflowId, employeeId: input.employee.id, stage: ctx.getWorkflow()?.stage, eventType: "tool_blocked", toolName: toolCall.name, status: "blocked", error: pre.reason, data: { code: pre.code, input: args } });
        return { block: true, reason: `[${pre.code}] ${pre.reason}` };
      }
      events.push({ type: "tool_start", tool: toolCall.name, at: clock.nowIso() });
      return undefined;
    };

    const startCount = agent.state.messages.length;
    let inputTokens = 0;
    let outputTokens = 0;
    let limitHit: string | undefined;
    const unsubscribe = agent.subscribe((e: AgentEvent) => {
      if (e.type === "turn_start") {
        stats.steps++;
        if (stats.steps > settings.maxSteps) {
          limitHit = `Maximum of ${settings.maxSteps} agent steps reached`;
          events.push({ type: "limit", detail: limitHit, at: clock.nowIso() });
          agent.abort();
        }
      }
      if (e.type === "message_end" && (e.message as AssistantMessage).role === "assistant") {
        const m = e.message as AssistantMessage;
        inputTokens += m.usage?.input ?? 0;
        outputTokens += m.usage?.output ?? 0;
        const calls = m.content.filter((c) => c.type === "toolCall").map((c) => (c as { name: string }).name);
        events.push({ type: "llm_turn", detail: calls.length ? `Requested: ${calls.join(", ")}` : "Replied", at: clock.nowIso() });
        logEvent({
          runId, conversationId: input.conversationId, workflowId: ctx.getWorkflow()?.workflowId, employeeId: input.employee.id, stage: ctx.getWorkflow()?.stage,
          eventType: "llm_response", status: m.stopReason === "error" ? "error" : "success", error: m.errorMessage ?? null,
          data: { stopReason: m.stopReason, toolCalls: calls, tokens: { input: m.usage?.input, output: m.usage?.output }, text: m.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("").slice(0, 500) },
        });
      }
    });
    const timer = setTimeout(() => {
      limitHit = `Run exceeded ${settings.runTimeoutMs} ms`;
      events.push({ type: "limit", detail: limitHit, at: clock.nowIso() });
      agent.abort();
    }, settings.runTimeoutMs);

    let error: string | undefined;
    try {
      await agent.prompt(input.text);
    } catch (e) {
      error = (e as Error).message;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      agent.beforeToolCall = undefined;
    }
    error ??= agent.state.errorMessage;

    const produced = agent.state.messages.slice(startCount);
    const replies = produced
      .filter((m): m is AssistantMessage => (m as AssistantMessage).role === "assistant" && (m as AssistantMessage).stopReason !== "error" && (m as AssistantMessage).stopReason !== "aborted")
      .map((m) => m.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("").trim())
      .filter(Boolean);
    const reply = replies[replies.length - 1] ?? "";
    // Persist the model transcript (without failed/aborted partial turns that would confuse the next run).
    const cleaned = cleanTranscript(agent.state.messages);
    agent.state.messages = cleaned;
    conversationService.saveAgentMessages(input.conversationId, cleaned);

    const status: RunResult["status"] = limitHit ? "aborted" : error ? "failed" : "completed";
    const durationMs = Date.now() - t0;
    const wfAtEnd = ctx.getWorkflow();
    getDb()
      .prepare("UPDATE agent_runs SET status=?, steps=?, tool_calls=?, input_tokens=?, output_tokens=?, error=?, ended_at=?, duration_ms=?, workflow_id=COALESCE(?, workflow_id) WHERE id=?")
      .run(status, stats.steps, stats.toolCalls, inputTokens, outputTokens, limitHit ?? error ?? null, clock.nowIso(), durationMs, wfAtEnd?.workflowId ?? null, runId);
    logEvent({
      runId, conversationId: input.conversationId, workflowId: wfAtEnd?.workflowId, employeeId: input.employee.id, stage: wfAtEnd?.stage, eventType: "agent_run_end",
      status: status === "completed" ? "success" : "error", durationMs, error: limitHit ?? error ?? null, data: { steps: stats.steps, toolCalls: stats.toolCalls, retries: stats.retries, inputTokens, outputTokens },
    });
    return { runId, reply, events, steps: stats.steps, toolCalls: stats.toolCalls, retries: stats.retries, inputTokens, outputTokens, durationMs, mode: info.mode, model: info.label, status, error: limitHit ?? error };
  }
}

/** Drop trailing assistant turns that ended in error/abort and any orphaned tool calls. */
function cleanTranscript(messages: AgentMessage[]): AgentMessage[] {
  const out = [...messages];
  while (out.length) {
    const last = out[out.length - 1] as AssistantMessage;
    if (last.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted" || last.content.some((c) => c.type === "toolCall"))) out.pop();
    else if ((last as { role: string }).role === "toolResult") out.pop();
    else break;
  }
  return out;
}

export const agentRuntime = new AgentRuntime();
