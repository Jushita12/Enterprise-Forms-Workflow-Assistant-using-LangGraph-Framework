import { agentRuntime, type RunResult } from "../agent/runtime.js";
import { clock } from "../lib/clock.js";
import { conflict, toAppError } from "../lib/errors.js";
import { logEvent } from "../observability/logger.js";
import { attachmentService } from "../services/attachments.js";
import { conversationService, type ChatMessage } from "../services/conversations.js";
import type { Employee } from "../services/employees.js";
import { workflowEngine } from "../workflow/engine.js";
import { storeMetrics } from "../workflow/metrics.js";
import { PRE_SUBMISSION, type WorkflowState } from "../workflow/state.js";
import { executeTool } from "./executor.js";
import type { ToolContext } from "./types.js";

/**
 * Conversation orchestration around the Pi runtime:
 * de-duplication, per-conversation locking, deterministic human confirmation,
 * fallbacks when the model fails, and metrics.
 */

const locks = new Set<string>();

const CONFIRM_RE = /^\s*(yes|yep|yeah|yup|y|confirm(ed)?|submit( it)?( now)?|go ahead|looks good|correct|that'?s (right|correct)|please submit|ok(ay)?[, ]*submit|send it)\b/i;
const NEGATION_RE = /\b(no|not|don'?t|wait|change|hold on|but|cancel|edit)\b/i;

/** Explicit confirmation is detected by the harness from the employee's own words, never by the model. */
export function isExplicitConfirmation(text: string): boolean {
  return CONFIRM_RE.test(text) && !NEGATION_RE.test(text) && text.length < 80;
}

export interface ChatResponse {
  duplicate?: boolean;
  messages: ChatMessage[];
  workflow: ReturnType<typeof workflowEngine.view> | null;
  run?: Omit<RunResult, "reply">;
}

function toolCtx(employee: Employee, conversationId: string, runId: string | null): ToolContext {
  return {
    employee, conversationId, runId,
    stats: { steps: 0, toolCalls: 0, signatures: new Map(), retries: 0 },
    getWorkflow: () => workflowEngine.activeForConversation(conversationId),
  };
}

function preview(s: WorkflowState): string {
  const snap = workflowEngine.snapshot(s);
  return `Here's your ${snap.form_name} for review:\n${snap.summary.map((l) => `• ${l}`).join("\n")}${snap.approval_required ? `\n\nThis needs approval: ${snap.approvers.join("; ")}.` : ""}\n\nShall I submit it? Press "Confirm & submit" or reply "yes, submit".`;
}

function fallbackReply(s: WorkflowState | null, error?: string): string {
  if (s && PRE_SUBMISSION.includes(s.stage)) {
    const prefix = error ? "I had trouble reaching the assistant model just now, but your form is saved. " : "";
    return prefix + (s.stage === "awaiting_confirmation" ? preview(s) : s.nextQuestion ?? "What would you like to do next?");
  }
  return error ? "Sorry, I couldn't reach the assistant model just now. Please try again in a moment." : "Sorry, I couldn't process that. Could you try again?";
}

export function workflowView(conversationId: string) {
  const s = workflowEngine.activeForConversation(conversationId);
  return s ? workflowEngine.view(s) : null;
}

function submitReply(data: Record<string, any>, s: WorkflowState): string {
  const approvals = (data.approvals ?? []) as Array<{ role: string; approver: string }>;
  const status = data.status === "approved" ? "It was approved automatically under the leave policy."
    : data.status === "pending_approval" ? `It's waiting for approval: ${approvals.map((a) => `${a.role} (${a.approver})`).join(", then ") || "approval request pending"}.`
      : "It has been sent for processing.";
  return `Your ${s.formName} has been submitted. Reference: ${data.reference}. ${status}`;
}

async function runAgentTurn(employee: Employee, conversationId: string, modelText: string, opts: { confirmedNow: boolean }) {
  const result = await agentRuntime.run({ conversationId, employee, text: modelText });
  let reply = result.reply;
  let after = workflowEngine.activeForConversation(conversationId);

  // Deterministic completion: the employee confirmed, but the model did not call the submit tool.
  const submitAttempted = result.events.some((e) => e.tool?.startsWith("submit_"));
  if (opts.confirmedNow && after && workflowEngine.isConfirmed(after) && after.submission.status !== "submitted" && !submitAttempted) {
    const tool = after.workflowType === "leave" ? "submit_leave_application" : "submit_business_form";
    logEvent({ runId: result.runId, conversationId, workflowId: after.workflowId, employeeId: employee.id, stage: after.stage, eventType: "harness_fallback", status: "info", data: { action: tool, reason: "Confirmed but model did not submit" } });
    const r = await executeTool(toolCtx(employee, conversationId, result.runId), tool, {});
    after = workflowEngine.activeForConversation(conversationId);
    reply = r.ok ? submitReply(r.output!.data, after!) : `I couldn't submit it: ${r.blocked?.reason ?? r.error?.message}. Your form is saved; you can retry in a moment.`;
    result.events.push({ type: "tool_end", tool, status: r.ok ? "success" : "error", detail: r.ok ? r.output!.summary : r.error?.message, at: clock.nowIso() });
  }
  if (!reply) reply = fallbackReply(after, result.error);
  if (after && PRE_SUBMISSION.includes(after.stage) && (after.missingFields.length || after.validationErrors.length)) {
    after.counters.clarificationTurns += 1;
    workflowEngine.save(after);
  }
  return { result, reply, after };
}

export const chatService = {
  async sendMessage(employee: Employee, conversationId: string, input: { text: string; clientMessageId?: string; attachmentIds?: string[] }): Promise<ChatResponse> {
    conversationService.get(employee.id, conversationId);
    if (input.clientMessageId && conversationService.findByClientId(conversationId, input.clientMessageId)) {
      return { duplicate: true, messages: [], workflow: workflowView(conversationId) };
    }
    if (locks.has(conversationId)) throw conflict("I'm still working on your previous message. Please wait a moment.");
    locks.add(conversationId);
    try {
      const text = input.text.trim().slice(0, 4000);
      const attachments = (input.attachmentIds ?? []).map((id) => attachmentService.assertOwned(employee.id, id));
      if (!text && !attachments.length) throw conflict("Message is empty.");
      const userMsg = conversationService.append(conversationId, "user", text || `Attached ${attachments.map((a) => a.filename).join(", ")}`,
        { attachments: attachments.map((a) => ({ id: a.id, filename: a.filename, size: a.size })) }, input.clientMessageId);
      const before = workflowEngine.activeForConversation(conversationId);
      logEvent({ conversationId, workflowId: before?.workflowId, employeeId: employee.id, stage: before?.stage, eventType: "user_message", status: "info", data: { text, attachments: attachments.length } });

      let confirmedNow = false;
      if (before) {
        before.counters.userTurns += 1;
        workflowEngine.save(before);
        if (["awaiting_confirmation", "failed"].includes(before.stage) && isExplicitConfirmation(text)) {
          try {
            workflowEngine.confirm(employee, before, before.confirmation.fingerprint, "message");
            confirmedNow = true;
          } catch (e) {
            logEvent({ conversationId, workflowId: before.workflowId, employeeId: employee.id, eventType: "confirmation", status: "error", error: toAppError(e).message });
          }
        }
      }
      const markers = attachments.map((a) => `[attached file: ${a.filename} (id: ${a.id})]`).join(" ");
      const { result, reply, after } = await runAgentTurn(employee, conversationId, [text, markers].filter(Boolean).join("\n"), { confirmedNow });
      const assistantMsg = conversationService.append(conversationId, "assistant", reply, {
        runId: result.runId, events: result.events, mode: result.mode, model: result.model, durationMs: result.durationMs,
        tokens: { input: result.inputTokens, output: result.outputTokens }, steps: result.steps, status: result.status, error: result.error ?? null,
      });
      if (after) storeMetrics(after);
      const { reply: _r, ...run } = { ...result, reply };
      void _r;
      return { messages: [userMsg, assistantMsg], workflow: after ? workflowEngine.view(after) : null, run };
    } finally {
      locks.delete(conversationId);
    }
  },

  /** Confirm button in the preview panel: record human confirmation, then let the agent submit. */
  async confirmAndSubmit(employee: Employee, conversationId: string, fingerprint: string | null): Promise<ChatResponse> {
    conversationService.get(employee.id, conversationId);
    const s = workflowEngine.activeForConversation(conversationId);
    if (!s) throw conflict("There is no form in progress to confirm.");
    if (locks.has(conversationId)) throw conflict("Still working on the previous action.");
    locks.add(conversationId);
    try {
      const retry = s.stage === "failed" && workflowEngine.isConfirmed(s);
      if (!retry) workflowEngine.confirm(employee, s, fingerprint, "button");
      const ev = conversationService.append(conversationId, "event", retry ? "You asked to retry the submission." : "You confirmed the application and asked to submit it.", { kind: retry ? "retry" : "confirmation" });
      const { result, reply, after } = await runAgentTurn(employee, conversationId, retry ? "[UI action: retry] The employee pressed Retry submission." : "[UI action: confirm] The employee pressed Confirm & submit on the current summary.", { confirmedNow: true });
      const msg = conversationService.append(conversationId, "assistant", reply, { runId: result.runId, events: result.events, mode: result.mode, durationMs: result.durationMs, status: result.status });
      if (after) storeMetrics(after);
      const { reply: _r, ...run } = { ...result, reply };
      void _r;
      return { messages: [ev, msg], workflow: after ? workflowEngine.view(after) : null, run };
    } finally {
      locks.delete(conversationId);
    }
  },

  /** Direct UI tool actions (save draft, cancel, resend approval) still go through the governed executor. */
  async uiTool(employee: Employee, conversationId: string, tool: "save_draft" | "cancel_workflow" | "request_manager_approval"): Promise<ChatResponse> {
    conversationService.get(employee.id, conversationId);
    const r = await executeTool(toolCtx(employee, conversationId, null), tool, tool === "cancel_workflow" ? { reason: "Cancelled from preview panel" } : {});
    if (!r.ok) throw r.error ?? conflict(r.blocked?.reason ?? "Action failed");
    const text = tool === "save_draft" ? `Draft saved as ${(r.output!.data.draft as { reference: string }).reference}. You can continue it later from here or from My Applications.`
      : tool === "cancel_workflow" ? `Cancelled the ${r.output!.data.form}. Nothing was submitted.`
        : r.output!.summary;
    const msg = conversationService.append(conversationId, "assistant", text, { kind: tool });
    const s = workflowEngine.activeForConversation(conversationId);
    if (s) storeMetrics(s);
    return { messages: [msg], workflow: s ? workflowEngine.view(s) : null };
  },

  /** Field edit from the preview panel. */
  editFields(employee: Employee, workflowId: string, fields: Record<string, unknown>) {
    const s = workflowEngine.loadForEmployee(employee, workflowId);
    if (s.employeeId !== employee.id) throw conflict("Only the applicant can edit this form.");
    const r = workflowEngine.update(employee, s, fields, "edit");
    let message: ChatMessage | null = null;
    if (s.conversationId && r.changed.length) {
      const template = workflowEngine.snapshot(r.state);
      message = conversationService.append(s.conversationId, "event", `You edited ${r.changed.map((k) => template.labels[k] ?? k).join(", ")} in the preview.`, { kind: "edit", fields: r.changed });
    }
    storeMetrics(r.state);
    return { workflow: workflowEngine.view(r.state), rejected: r.rejected, message };
  },

  /** Resume a draft (from My Applications) into a conversation, with a restored-state message. */
  resumeDraft(employee: Employee, idOrRef: string, conversationId?: string) {
    const convId = conversationId ?? conversationService.create(employee.id, "Resumed draft").id;
    conversationService.get(employee.id, convId);
    const s = workflowEngine.resume(employee, idOrRef, convId);
    const snap = workflowEngine.snapshot(s);
    const sofar = snap.summary.length ? `\n\nSo far:\n${snap.summary.map((l) => `• ${l}`).join("\n")}` : "";
    const next = s.stage === "awaiting_confirmation" ? `\n\n${preview(s)}` : `\n\n${s.nextQuestion ?? ""}`;
    const msg = conversationService.append(convId, "assistant", `Welcome back. I've restored your ${s.formName} (${s.reference}).${sofar}${next}`.trim(), { kind: "resume" });
    // Make the model aware of the restored context on the next turn.
    agentRuntime.drop(convId);
    return { conversationId: convId, workflow: workflowEngine.view(s), messages: [msg] };
  },
};
