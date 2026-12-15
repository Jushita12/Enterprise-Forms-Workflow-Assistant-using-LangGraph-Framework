import { getDb } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { AppError, toAppError } from "../lib/errors.js";
import { newId, stableStringify } from "../lib/ids.js";
import { logEvent, redact } from "../observability/logger.js";
import { settingsService } from "../services/settings.js";
import { toolByName } from "../tools/definitions.js";
import { workflowEngine } from "../workflow/engine.js";
import type { ToolContext, ToolDefinition, ToolOutput } from "./types.js";

export type Preflight = { ok: true; tool: ToolDefinition; args: unknown } | { ok: false; reason: string; code: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Governance gate. Runs before every tool call, whether it came from the model (via Pi's
 * beforeToolCall hook) or from the UI. The model cannot bypass any of these checks.
 */
export function preflight(ctx: ToolContext, name: string, rawArgs: unknown): Preflight {
  const tool = toolByName.get(name);
  if (!tool) return { ok: false, code: "UNKNOWN_TOOL", reason: `Tool '${name}' is not registered.` };

  // 1. input validation
  const parsed = tool.input.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return { ok: false, code: "INVALID_INPUT", reason: `Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"} ${i.message}`).join("; ")}` };
  }
  const args = parsed.data;

  // 2. execution limits & loop protection
  const agent = settingsService.get("agent");
  if (ctx.stats.toolCalls >= agent.maxToolCallsPerRun) {
    return { ok: false, code: "TOOL_LIMIT", reason: `Tool-call limit for one message reached (${agent.maxToolCallsPerRun}). Reply to the employee now.` };
  }
  const sig = `${name}:${stableStringify(args)}`;
  if ((ctx.stats.signatures.get(sig) ?? 0) >= 2) {
    return { ok: false, code: "LOOP_DETECTED", reason: `Repeated identical call to ${name} blocked (possible loop). Use the previous result.` };
  }

  // 3. permissions (never delegated to the model)
  if (tool.permission && !ctx.employee.permissions.includes(tool.permission)) {
    return { ok: false, code: "PERMISSION_DENIED", reason: `Permission denied: ${ctx.employee.name} does not have '${tool.permission}'.` };
  }
  try {
    tool.authorize?.(ctx, args);
  } catch (e) {
    return { ok: false, code: "PERMISSION_DENIED", reason: toAppError(e).message };
  }

  // 4. workflow state preconditions
  if (tool.requires?.activeWorkflow || tool.requires?.confirmation) {
    const state = ctx.getWorkflow();
    if (!state) return { ok: false, code: "NO_WORKFLOW", reason: "No form is in progress in this conversation." };
    if (state.employeeId !== ctx.employee.id) return { ok: false, code: "PERMISSION_DENIED", reason: "This workflow belongs to another employee." };
    if (tool.requires.workflowType && state.workflowType !== tool.requires.workflowType) {
      return { ok: false, code: "WRONG_WORKFLOW", reason: `${name} can't be used for a ${state.formName}. Use ${state.workflowType === "leave" ? "submit_leave_application" : "submit_business_form"}.` };
    }
    // 5. confirmation for sensitive operations + duplicate prevention
    if (tool.requires.confirmation) {
      if (state.submission.status === "submitted") {
        return { ok: false, code: "ALREADY_SUBMITTED", reason: `Already submitted as ${state.reference}. Do not submit again.` };
      }
      if (state.submission.status === "submitting") {
        return { ok: false, code: "IN_PROGRESS", reason: "A submission for this form is already in progress." };
      }
      if (!workflowEngine.isConfirmed(state)) {
        return {
          ok: false, code: "CONFIRMATION_REQUIRED",
          reason: "Blocked: the employee has not confirmed the current version of the form. Show the summary and ask them to confirm (button or 'yes, submit').",
        };
      }
    }
  }
  return { ok: true, tool, args };
}

function record(ctx: ToolContext, row: {
  id: string; toolCallId?: string; name: string; status: string; attempts: number; input: unknown; output?: unknown; error?: string; started: string; duration: number;
}) {
  const wfId = ctx.getWorkflow()?.workflowId ?? null;
  getDb()
    .prepare(`INSERT INTO tool_executions (id,run_id,conversation_id,workflow_id,employee_id,tool_call_id,tool_name,status,attempts,input,output,error,started_at,duration_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.id, ctx.runId, ctx.conversationId, wfId, ctx.employee.id, row.toolCallId ?? null, row.name, row.status, row.attempts,
      JSON.stringify(redact(row.input)), row.output === undefined ? null : JSON.stringify(redact(row.output)), row.error ?? null, row.started, row.duration);
  return wfId;
}

async function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppError("timeout", `${name} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ExecutionResult {
  ok: boolean;
  output?: ToolOutput;
  error?: AppError;
  blocked?: { code: string; reason: string };
  attempts: number;
  durationMs: number;
}

/** Execute a tool with governance, timeout, bounded retries for transient failures, and auditing. */
export async function executeTool(ctx: ToolContext, name: string, rawArgs: unknown, toolCallId?: string): Promise<ExecutionResult> {
  const started = clock.nowIso();
  const t0 = Date.now();
  const execId = newId("tex");
  const pre = preflight(ctx, name, rawArgs);
  const stage = ctx.getWorkflow()?.stage ?? null;
  if (!pre.ok) {
    const wfId = record(ctx, { id: execId, toolCallId, name, status: "blocked", attempts: 0, input: rawArgs, error: pre.reason, started, duration: Date.now() - t0 });
    logEvent({ runId: ctx.runId, conversationId: ctx.conversationId, workflowId: wfId, employeeId: ctx.employee.id, stage, eventType: "tool_blocked", toolName: name, status: "blocked", error: pre.reason, data: { code: pre.code, input: rawArgs } });
    return { ok: false, blocked: { code: pre.code, reason: pre.reason }, attempts: 0, durationMs: Date.now() - t0 };
  }
  ctx.stats.toolCalls += 1;
  const sig = `${name}:${stableStringify(pre.args)}`;
  ctx.stats.signatures.set(sig, (ctx.stats.signatures.get(sig) ?? 0) + 1);

  const agent = settingsService.get("agent");
  const timeout = pre.tool.timeoutMs ?? agent.toolTimeoutMs;
  const maxAttempts = pre.tool.retryable === false ? 1 : agent.retryLimit + 1;
  logEvent({ runId: ctx.runId, conversationId: ctx.conversationId, workflowId: ctx.getWorkflow()?.workflowId, employeeId: ctx.employee.id, stage, eventType: "tool_call", toolName: name, status: "started", data: { input: pre.args, mutating: !!pre.tool.mutating } });

  let attempts = 0;
  let lastErr: AppError | undefined;
  while (attempts < maxAttempts) {
    attempts++;
    try {
      const output = await withTimeout(pre.tool.handler(ctx, pre.args), timeout, name);
      const duration = Date.now() - t0;
      const wfId = record(ctx, { id: execId, toolCallId, name, status: "success", attempts, input: pre.args, output: output.data, started, duration });
      logEvent({ runId: ctx.runId, conversationId: ctx.conversationId, workflowId: wfId, employeeId: ctx.employee.id, stage: ctx.getWorkflow()?.stage ?? stage, eventType: "tool_result", toolName: name, status: "success", durationMs: duration, data: { attempts, summary: output.summary, output: output.data } });
      bumpWorkflowCounters(ctx, name, attempts);
      return { ok: true, output, attempts, durationMs: duration };
    } catch (err) {
      lastErr = toAppError(err);
      const willRetry = lastErr.retryable && attempts < maxAttempts;
      logEvent({
        runId: ctx.runId, conversationId: ctx.conversationId, workflowId: ctx.getWorkflow()?.workflowId, employeeId: ctx.employee.id, stage: ctx.getWorkflow()?.stage ?? stage,
        eventType: willRetry ? "tool_retry" : "tool_error", toolName: name, status: "error", error: lastErr.message, durationMs: Date.now() - t0,
        data: { attempt: attempts, kind: lastErr.kind, retryable: lastErr.retryable },
      });
      if (!willRetry) break;
      ctx.stats.retries += 1;
      await sleep(Math.min(150 * 2 ** (attempts - 1), 1500));
    }
  }
  const duration = Date.now() - t0;
  const wfId = record(ctx, { id: execId, toolCallId, name, status: lastErr?.kind === "timeout" ? "timeout" : "error", attempts, input: pre.args, error: lastErr?.message, started, duration });
  void wfId;
  bumpWorkflowCounters(ctx, name, attempts);
  return { ok: false, error: lastErr, attempts, durationMs: duration };
}

function bumpWorkflowCounters(ctx: ToolContext, name: string, attempts: number) {
  const s = ctx.getWorkflow();
  if (!s) return;
  s.counters.toolCalls += 1;
  if (attempts > 1 && !name.startsWith("submit_")) s.counters.retries += attempts - 1;
  s.lastTool = name;
  getDb().prepare("UPDATE workflows SET state=? WHERE id=?").run(JSON.stringify(s), s.workflowId);
}
