import { fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage, type Context, type Message, type ToolResultMessage } from "@mariozechner/pi-ai";
import { extractFields, type AttachmentRef, type Snapshot } from "./extract.js";
import type { FieldSpec } from "../../forms/specs.js";

/**
 * Deterministic "model" for demo mode, plugged into Pi through pi-ai's faux provider.
 * It sees exactly what a real LLM sees (system prompt + transcript + tool results) and
 * answers with text or real tool calls, so the Pi agent loop, the harness governance and
 * the workflow engine all run unchanged.
 */

interface DemoContext {
  today: string;
  employee: { id: string; name: string; permissions: string[] };
  forms: Array<{ form_id: string; name: string; workflow_type: string; allowed: boolean; keywords: string[] }>;
  active_workflow: (Snapshot & { field_specs: FieldSpec[] }) | null;
}

interface StepResult {
  name: string;
  isError: boolean;
  text: string;
  data: any;
}

const PRE = ["intent_detection", "employee_retrieval", "form_collection", "validation", "awaiting_confirmation", "failed"];

function textOf(m: Message): string {
  if (typeof m.content === "string") return m.content;
  return m.content.map((c) => ("text" in c ? c.text : "")).join("");
}

function parseContext(systemPrompt?: string): DemoContext {
  const m = /<context>\s*([\s\S]*?)\s*<\/context>/.exec(systemPrompt ?? "");
  return JSON.parse(m?.[1] ?? "{}");
}

function parseResult(tr: ToolResultMessage): StepResult {
  const text = textOf(tr as unknown as Message);
  const m = /<result>([\s\S]*)<\/result>/.exec(text);
  let data: any = null;
  try {
    data = m ? JSON.parse(m[1]) : null;
  } catch {
    data = null;
  }
  return { name: tr.toolName, isError: tr.isError, text: text.replace(/<result>[\s\S]*<\/result>/, "").trim(), data };
}

function attachmentsIn(text: string): AttachmentRef[] {
  return [...text.matchAll(/\[attached file: (.+?) \(id: (att_\w+)\)\]/gi)].map((m) => ({ name: m[1], id: m[2] }));
}

const AFFIRM = /^\s*(yes|yep|yeah|yup|y|confirm(ed)?|submit( it)?( now)?|go ahead|looks good|correct|that'?s (right|correct)|please submit|ok(ay)?[, ]*submit|send it)\b/i;
const NEGATE = /\b(no|not|don'?t|wait|change|hold on|but|cancel)\b/i;
const isAffirmative = (t: string) => AFFIRM.test(t) && !NEGATE.test(t);
const isCancel = (t: string) => /^\s*(cancel|abort|stop|never ?mind|forget it|discard)\b/i.test(t) || /\b(cancel|discard|abandon) (this|the|my) (application|form|request|draft|claim)\b/i.test(t);
const APPLY = /\b(apply|request|submit|need|want|would like|file|raise|claim|book|take|start|new|open|get|make|requesting)\b/i;

function detectForm(t: string, forms: DemoContext["forms"]): DemoContext["forms"][number] | undefined {
  let best: { form: DemoContext["forms"][number]; score: number } | undefined;
  for (const f of forms) {
    for (const k of f.keywords) {
      const re = new RegExp(`(^|[^a-z])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`, "i");
      if (re.test(t)) {
        const score = k.length + (f.workflow_type === "leave" && /leave/.test(t) ? 5 : 0);
        if (!best || score > best.score) best = { form: f, score };
      }
    }
  }
  return best?.form;
}

function submitToolFor(type: string | undefined) {
  return type === "leave" ? "submit_leave_application" : "submit_business_form";
}

const formLabel = (name: string) => (/^HR Leave/.test(name) ? "leave application" : name);
const call = (name: string, args: Record<string, unknown> = {}) => ({ name, args });
type Plan = { calls?: Array<{ name: string; args: Record<string, unknown> }>; text?: string };

function respond(plan: Plan): AssistantMessage {
  if (plan.calls?.length) {
    return fauxAssistantMessage([...(plan.text ? [fauxText(plan.text)] : []), ...plan.calls.map((c) => fauxToolCall(c.name, c.args))], { stopReason: "toolUse" });
  }
  return fauxAssistantMessage(plan.text ?? "How can I help?");
}

// ---------------------------------------------------------------------------- user turn

function planForUser(raw: string, ctx: DemoContext): Plan {
  const text = raw.replace(/\[attached file:[^\]]*\]/gi, "").trim();
  const t = text.toLowerCase();
  const attachments = attachmentsIn(raw);
  const snap = ctx.active_workflow;
  const stage = snap?.stage;
  const active = !!snap && PRE.includes(stage!);
  const first = ctx.employee.name.split(" ")[0];

  if (raw.startsWith("[UI action: confirm]")) return { calls: [call(submitToolFor(snap?.workflow_type))] };
  if (raw.startsWith("[UI action: retry]")) return { calls: [call(submitToolFor(snap?.workflow_type))] };
  if (raw.startsWith("[UI action: resume")) return { calls: [call("validate_form")] };

  if (!text && attachments.length && active) {
    return { calls: [call("update_form_fields", { fields: extractFields(raw, snap!.field_specs, snap, ctx.today, { attachments, selfId: ctx.employee.id }) })] };
  }
  if (/^(hi|hello|hey|good (morning|afternoon|evening))\b[!. ]*$/i.test(t)) {
    return { text: `Hi ${first}! I can help you apply for leave, request IT access, raise a business request or claim expenses, and check your leave balance or application status. What do you need today?` };
  }
  if (/^(help|what can you do|\?)/.test(t)) {
    return { text: "Here's what I can do: apply for leave, check your leave balance, request access to a company system, raise a general business request, submit an expense claim, check the status of your applications, and pick up a draft you started earlier. Just tell me what you need in your own words." };
  }
  if (active && isCancel(t)) return { calls: [call("cancel_workflow", { reason: "Cancelled in chat" })] };
  if (stage === "info_requested" && snap?.reference) return { calls: [call("provide_additional_info", { reference: snap.reference, information: text })] };
  if ((stage === "awaiting_confirmation" || stage === "failed") && (isAffirmative(t) || /\b(retry|try again|resubmit)\b/.test(t))) {
    return { calls: [call(submitToolFor(snap?.workflow_type))] };
  }
  if (stage === "pending_approval" && /\b(resend|re-send|request approval|send (the )?approval|retry)\b/.test(t)) return { calls: [call("request_manager_approval")] };
  if (active && /\b(save (it |this |my )?(as )?(a )?draft|save (it|this) for later|i'?ll (finish|continue|do) (it|this)? ?later|save for later)\b/.test(t)) {
    return { calls: [call("save_draft")] };
  }

  const ref = /\b((?:LV|ITA|BR|EXP)-\d{4}-\d{6}|DRAFT-[A-Z0-9]{6})\b/i.exec(text);
  if (ref && !/\b(continue|resume)\b/.test(t)) return { calls: [call("get_application_status", { reference: ref[1].toUpperCase() })] };
  if (/\b(continue|resume|pick up|carry on|finish|get back to)\b/.test(t) && /\b(draft|application|form|request|claim|where i left|it|leave)\b/.test(t) && !/\bnew\b/.test(t)) {
    if (ref) return { calls: [call("resume_draft", { application_id: ref[1].toUpperCase() })] };
    return { calls: [call("get_draft")] };
  }
  if (/\b(my )?drafts?\b/.test(t) && !APPLY.test(t)) return { calls: [call("get_draft")] };
  if (/\b(balance|remaining|left|how many (leave |vacation )?days|entitlement)\b/.test(t) && /\b(leave|days?|balance|pto|vacation|annual|sick)\b/.test(t) && !/\bapply\b/.test(t)) {
    const type = /\bsick\b/.test(t) ? "sick" : /\bannual|vacation|pto\b/.test(t) ? "annual" : /\bemergency\b/.test(t) ? "emergency" : undefined;
    return { calls: [call("get_leave_balance", type ? { leave_type: type } : {})] };
  }
  if (/\b(status|track|progress)\b/.test(t) && /\b(my|application|applications|request|requests|submission)\b/.test(t) || /\b(my|all) (applications|requests|submissions)\b/.test(t) || /\bwhat have i submitted\b/.test(t)) {
    return { calls: [call("list_employee_applications")] };
  }
  if (/\b(leave )?polic(y|ies)\b|\bpublic holidays?\b/.test(t) && !APPLY.test(t)) return { calls: [call("check_leave_policy")] };
  if (/\bwho is my manager\b|\bmy (profile|manager|department)\b/.test(t) && !APPLY.test(t)) return { calls: [call("get_employee_profile")] };

  const form = detectForm(t, ctx.forms);
  if (form && (!active || (form.form_id !== snap!.form_id && APPLY.test(t)))) {
    if (!active || form.form_id !== snap!.form_id) return { calls: [call("start_workflow", { form_id: form.form_id })] };
  }
  if (active && isAffirmative(t) && stage !== "awaiting_confirmation") {
    return { text: `It's not quite ready to submit yet. ${snap!.next_question ?? ""}`.trim() };
  }
  if (active) {
    const fields = extractFields(raw, snap!.field_specs, snap, ctx.today, { attachments, selfId: ctx.employee.id });
    if (Object.keys(fields).length) return { calls: [call("update_form_fields", { fields })] };
    return { text: `Sorry, I didn't catch that. ${snap!.next_question ?? "What would you like to change?"}` };
  }
  if (stage === "pending_approval" || stage === "info_requested") {
    return { text: `Your ${snap!.form_name} ${snap!.reference} is waiting for approval. I'll post an update here when the approver decides. Anything else I can help with?` };
  }
  return { text: "I can help with leave applications, IT access requests, general business requests and expense claims, and I can check your leave balance or application status. What would you like to do?" };
}

// ---------------------------------------------------------------------------- after tool results

function ackFor(changed: string[], snap: Snapshot): string {
  const lines = snap.summary.filter((line) => changed.some((k) => line.startsWith(`${snap.labels[k]}:`)));
  if (!lines.length) return "";
  if (snap.workflow_type === "leave" && changed.some((k) => ["start_date", "end_date"].includes(k)) && snap.fields.number_of_days) {
    const days = snap.fields.number_of_days as number;
    return `Got it: ${lines.filter((l) => !l.startsWith("Number of")).join(", ")} (${days} working day${days === 1 ? "" : "s"}).`;
  }
  return `Got it: ${lines.join(", ")}.`;
}

function previewText(snap: Snapshot): string {
  const lines = snap.summary.map((l) => `• ${l}`).join("\n");
  const approval = snap.approval_required ? `\n\nThis needs approval: ${snap.approvers.join("; ")}.` : "\n\nNo approval is needed for this one.";
  const warn = snap.warnings.length ? `\n\nNote: ${snap.warnings.join(" ")}` : "";
  return `Here's your ${snap.form_name} for review:\n${lines}${approval}${warn}\n\nShall I submit it? Press "Confirm & submit" or reply "yes, submit". You can also edit any field in the preview first.`;
}

function stateReply(snap: Snapshot, prefix = ""): string {
  if (snap.stage === "awaiting_confirmation") return [prefix, previewText(snap)].filter(Boolean).join("\n\n");
  const err = snap.validation_errors[0];
  const next = snap.missing_fields.length ? snap.next_question : null;
  const warn = snap.warnings.find((w) => /mentioned/.test(w));
  return [prefix, warn, err && (!next || snap.missing_fields.length === 0 || err.code !== "TOO_SHORT") ? err.message : null, next].filter(Boolean).join(" ");
}

function latestSnapshot(results: StepResult[], ctx: DemoContext): (Snapshot & { field_specs?: FieldSpec[] }) | null {
  for (let i = results.length - 1; i >= 0; i--) {
    const w = results[i].data?.workflow;
    if (w) return { ...w, field_specs: results[i].data.field_specs ?? (ctx.active_workflow?.form_id === w.form_id ? ctx.active_workflow?.field_specs : undefined) };
  }
  return ctx.active_workflow;
}

function planAfterTools(step: StepResult[], run: StepResult[], userText: string, ctx: DemoContext): Plan {
  const last = step[step.length - 1];
  const snap = latestSnapshot(run, ctx);
  const t = userText.toLowerCase();

  if (last.isError) {
    if (/CONFIRMATION_REQUIRED|not confirmed/i.test(last.text)) {
      return { text: snap?.stage === "awaiting_confirmation" ? `I can't submit until you confirm the summary.\n\n${previewText(snap)}` : `I can't submit yet. ${snap?.next_question ?? ""}`.trim() };
    }
    if (last.name.startsWith("submit_")) {
      return { text: `I couldn't submit it: ${last.text} Nothing was lost; your form is saved exactly as it was. You can press "Retry submission" or say "retry" in a moment.` };
    }
    if (last.name === "request_manager_approval") return { text: `The approval service is still not responding (${last.text}). Your application is submitted and safe; try "resend approval" again shortly.` };
    if (last.name === "start_workflow") return { text: `${last.text.replace(/^Permission denied: /, "")} If you think you should have access, please contact your manager or the IT service desk.` };
    if (/LOOP_DETECTED|limit/i.test(last.text)) return { text: snap?.next_question ?? "Let's continue. What would you like to do next?" };
    return { text: `Sorry, that didn't work: ${last.text}` };
  }

  switch (last.name) {
    case "start_workflow": {
      const specs = last.data?.field_specs as FieldSpec[];
      const fields = extractFields(userText, specs, last.data.workflow, ctx.today, { attachments: attachmentsIn(userText), selfId: ctx.employee.id, initial: true });
      if (Object.keys(fields).length && !run.some((r) => r.name === "update_form_fields")) return { calls: [call("update_form_fields", { fields })] };
      return { text: `Sure, let's do your ${formLabel(snap!.form_name)}. ${stateReply(snap!)}` };
    }
    case "update_form_fields": {
      const rejected = (last.data?.rejected ?? []) as Array<{ field: string; message: string; code: string }>;
      const changed = (last.data?.changed ?? []) as string[];
      const intro = run.some((r) => r.name === "start_workflow") ? `Sure, I'll help with your ${formLabel(snap!.form_name)}. ` : run.some((r) => r.name === "resume_draft") ? "" : "";
      const ack = snap!.stage === "awaiting_confirmation" ? "" : ackFor(changed, snap!);
      const rej = rejected.map((r) => r.message).join(" ");
      return { text: stateReply(snap!, [intro + ack, rej].filter(Boolean).join(" ").trim()) };
    }
    case "validate_form":
    case "resume_draft": {
      const s = snap!;
      const sofar = s.summary.length ? `So far:\n${s.summary.map((l) => `• ${l}`).join("\n")}` : "";
      if (s.stage === "awaiting_confirmation") return { text: `Welcome back. I've restored your ${s.form_name} (${s.reference}).\n\n${previewText(s)}` };
      return { text: [`Welcome back. I've restored your ${s.form_name} (${s.reference}).`, sofar, stateReply(s)].filter(Boolean).join("\n\n") };
    }
    case "get_draft": {
      const drafts = (last.data?.drafts ?? []) as Array<{ reference: string; form: string; updated_at: string; in_this_conversation: boolean; status: string; leave_type?: string; start_date?: string }>;
      if (last.data?.draft) return { text: `${last.data.draft.reference} is a ${last.data.draft.form} (${last.data.draft.status}).` };
      if (!drafts.length) return { text: "You don't have any unfinished drafts. What would you like to start?" };
      const wantsResume = /\b(continue|resume|pick up|carry on|finish|get back to)\b/.test(t);
      const form = detectForm(t, ctx.forms);
      const candidates = form ? drafts.filter((d) => d.form === form.name) : drafts;
      if (wantsResume && candidates.length >= 1 && !run.some((r) => r.name === "resume_draft")) {
        const pick = candidates[0];
        if (candidates.length === 1 || /\b(yesterday|last|latest|recent)\b/.test(t)) return { calls: [call("resume_draft", { application_id: pick.reference })] };
      }
      const list = drafts.map((d) => `• ${d.reference}: ${d.form}${d.start_date ? ` (from ${d.start_date})` : ""}, last updated ${d.updated_at.slice(0, 10)}`).join("\n");
      return { text: `You have ${drafts.length} unfinished draft${drafts.length === 1 ? "" : "s"}:\n${list}\n\nWhich one would you like to continue? Just tell me the reference.` };
    }
    case "submit_leave_application":
    case "submit_business_form": {
      const d = last.data;
      const status = d.status === "approved" ? "It was approved automatically under the leave policy, and your balance has been updated."
        : d.status === "pending_approval"
          ? d.approval_request_error
            ? `It's waiting for approval, but the approval service didn't respond, so your approver hasn't been notified yet. Say "resend approval" to try again.`
            : `It's now waiting for approval: ${d.approvals.map((a: any) => `${a.role} (${a.approver})`).join(", then ")}. I'll post an update here when they decide.`
          : `It has been sent to the ${snap?.form_name ?? "relevant"} team for processing.`;
      return { text: `${d.duplicate ? "Your earlier submission did go through, so I didn't send it twice. " : "Done! "}Your ${snap?.form_name ?? "application"} has been submitted. Reference: ${d.reference}. ${status}` };
    }
    case "request_manager_approval":
      return { text: `Approval has been requested for ${last.data?.workflow?.reference ?? last.data?.reference}. ${last.data?.workflow?.approvers?.join("; ") ?? ""}`.trim() };
    case "save_draft":
      return { text: `Saved as draft ${last.data.draft.reference}. You can come back any time; just say "continue my draft" or use My Applications.` };
    case "cancel_workflow":
      return { text: `Okay, I've cancelled that ${last.data.form}. Nothing was submitted. Anything else I can help with?` };
    case "get_leave_balance": {
      const bals = (last.data?.balances ?? []) as Array<{ label: string; available: number; entitled: number; used: number; pending: number }>;
      const lines = bals.filter((b) => b.entitled > 0).map((b) => `• ${b.label}: ${b.available} day${b.available === 1 ? "" : "s"} available (${b.entitled} entitled, ${b.used} used${b.pending ? `, ${b.pending} pending approval` : ""})`).join("\n");
      const active = ctx.active_workflow && PRE.includes(ctx.active_workflow.stage) ? `\n\nBack to your ${ctx.active_workflow.form_name}: ${ctx.active_workflow.next_question ?? ""}` : "";
      return { text: `Here's your leave balance:\n${lines}${active}` };
    }
    case "list_employee_applications": {
      const apps = (last.data?.applications ?? []) as Array<{ reference: string; form: string; status: string; approval_stage?: string }>;
      if (!apps.length) return { text: "You don't have any applications yet." };
      return { text: `Your recent applications:\n${apps.slice(0, 8).map((a) => `• ${a.reference}: ${a.form}, ${a.status.replace("_", " ")}${a.approval_stage ? ` (${a.approval_stage})` : ""}`).join("\n")}` };
    }
    case "get_application_status": {
      const a = last.data.application;
      const approvals = (last.data.approvals ?? []) as Array<{ approver: string; role: string; status: string; comment?: string }>;
      const ap = approvals.length ? ` Approvals: ${approvals.map((x) => `${x.role} ${x.approver}: ${x.status}${x.comment ? ` ("${x.comment}")` : ""}`).join("; ")}.` : "";
      return { text: `${a.reference} (${a.form}) is ${a.status.replace("_", " ")}${a.approval_stage ? `: ${a.approval_stage}` : ""}.${ap}` };
    }
    case "check_leave_policy": {
      const d = last.data;
      const hol = (d.upcoming_holidays ?? []).map((h: any) => `${h.name} (${h.date})`).join(", ");
      return { text: `Leave policy summary: requests longer than ${d.approval_threshold_days} working days need manager approval, and an emergency contact is needed above ${d.emergency_contact_over_days} days. Weekends${d.weekends_excluded ? " are" : " are not"} excluded from the day count. Upcoming public holidays: ${hol || "none configured"}.` };
    }
    case "get_employee_profile":
      return { text: last.text };
    case "provide_additional_info":
      return { text: `Thanks. I've sent that to your approver on ${last.data.application.reference}; it's back with them for review.` };
    default:
      return { text: last.text || "Done." };
  }
}

/** Faux provider response factory. */
export function demoResponder(context: Context): AssistantMessage {
  try {
    const ctx = parseContext(context.systemPrompt);
    const msgs = context.messages;
    const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
    const userText = lastUserIdx >= 0 ? textOf(msgs[lastUserIdx]).replace(/^\[Earlier conversation[^\]]*\]\n/, "") : "";
    const last = msgs[msgs.length - 1];
    if (!last || last.role === "user") return respond(planForUser(userText, ctx));
    const run: StepResult[] = msgs.slice(lastUserIdx + 1).filter((m): m is ToolResultMessage => m.role === "toolResult").map(parseResult);
    let stepStart = msgs.length - 1;
    while (stepStart > 0 && msgs[stepStart - 1].role === "toolResult") stepStart--;
    const step = msgs.slice(stepStart).filter((m): m is ToolResultMessage => m.role === "toolResult").map(parseResult);
    if (!step.length) return respond({ text: "How can I help?" });
    return respond(planAfterTools(step, run, userText, ctx));
  } catch (err) {
    return fauxAssistantMessage(`Sorry, something went wrong on my side (${err instanceof Error ? err.message : String(err)}). Please try again.`);
  }
}
