import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { Message } from "@mariozechner/pi-ai";
import { clock } from "../lib/clock.js";
import { formatDate } from "../lib/dates.js";
import { templateService } from "../services/templates.js";
import type { Employee } from "../services/employees.js";
import { workflowEngine } from "../workflow/engine.js";
import { fieldSpecs } from "../forms/specs.js";
import type { WorkflowState } from "../workflow/state.js";

/**
 * Context management.
 * - The authoritative form state is NOT taken from the chat transcript; it is rebuilt from the
 *   workflow store and placed in the system prompt on every run.
 * - Only a bounded window of recent transcript messages is sent to the model.
 */

export function buildContextBlock(employee: Employee, workflow: WorkflowState | null) {
  const today = clock.today();
  return {
    today,
    today_label: formatDate(today),
    employee: {
      id: employee.id, name: employee.name, department: employee.department, job_title: employee.jobTitle,
      manager: employee.managerName, employment_status: employee.employmentStatus, permissions: employee.permissions,
    },
    forms: templateService.list().map(({ template: t }) => ({
      form_id: t.id, name: t.name, description: t.description, workflow_type: t.workflowType,
      allowed: employee.permissions.includes(t.permission), keywords: t.intent.keywords,
    })),
    active_workflow: workflow ? { ...workflowEngine.snapshot(workflow), field_specs: fieldSpecs(workflow.formId) } : null,
  };
}

export function buildSystemPrompt(employee: Employee, workflow: WorkflowState | null): string {
  const ctx = buildContextBlock(employee, workflow);
  return `You are the Enterprise Forms & Workflow Assistant for Contoso (a development/demo environment with simulated HR and IT systems).
You help ${employee.name} complete HR and business forms through conversation.

How to work:
- Use tools for every fact. Never invent leave balances, policies, references, statuses or approvers.
- When the employee wants a form, call start_workflow with the matching form_id, then record every detail they gave with update_form_fields (exact field keys; dates as YYYY-MM-DD; today is ${ctx.today_label}).
- Ask for ONE missing item at a time. Use next_question from the latest workflow state as your guide. Never ask again for a value the state already has.
- If the employee changes a value, call update_form_fields again; the newest value wins.
- If the state shows validation_errors or rejected values, explain them plainly and ask how to fix them.
- When stage is "awaiting_confirmation", show a short summary of the fields and ask the employee to confirm (they can press "Confirm & submit" or reply "yes, submit"). Do not submit on your own.
- Only call submit_leave_application / submit_business_form when confirmation is "confirmed". The harness blocks any other attempt.
- Employees can only act for themselves. Do not try to read or file anything for another employee.
- If a tool is blocked or fails, tell the employee what happened in plain words and what they can do next. Never claim a submission succeeded unless a submit tool returned a reference.
- To continue an earlier form, use get_draft to list drafts and resume_draft to restore one.
- Keep replies short and friendly. Plain text, no markdown headings.

<context>
${JSON.stringify(ctx, null, 1)}
</context>`;
}

/** Keep the last `max` messages, starting at a user message so tool calls/results stay paired. */
export function pruneMessages(messages: AgentMessage[], max: number): AgentMessage[] {
  if (messages.length <= max) return messages;
  let start = messages.length - max;
  while (start < messages.length && (messages[start] as Message).role !== "user") start++;
  if (start >= messages.length) return messages.slice(-1);
  const kept = messages.slice(start);
  const first = kept[0] as Message;
  if (first.role === "user") {
    const note = `[Earlier conversation (${start} messages) omitted. The authoritative form state is in the system prompt.]\n`;
    const content = typeof first.content === "string" ? note + first.content : [{ type: "text" as const, text: note }, ...first.content];
    kept[0] = { ...first, content } as AgentMessage;
  }
  return kept;
}

export function convertToLlm(messages: AgentMessage[]): Message[] {
  return messages.filter((m): m is Message => {
    const role = (m as { role?: string }).role;
    return role === "user" || role === "assistant" || role === "toolResult";
  });
}
