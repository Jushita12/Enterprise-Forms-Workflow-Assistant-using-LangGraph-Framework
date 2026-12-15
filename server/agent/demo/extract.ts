import { extractDates, extractDayCount, parseDateRange } from "../../lib/dateParse.js";
import type { FieldSpec } from "../../forms/specs.js";

/**
 * Deterministic slot extraction for demo mode. It only decides which field a piece of text
 * belongs to; canonical normalisation and validation stay in the workflow engine.
 */

export interface Snapshot {
  workflow_id: string;
  form_id: string;
  form_name: string;
  workflow_type: "leave" | "business";
  stage: string;
  fields: Record<string, unknown>;
  summary: string[];
  labels: Record<string, string>;
  missing_fields: string[];
  pending_field: string | null;
  next_question: string | null;
  validation_errors: Array<{ field?: string; code: string; message: string }>;
  warnings: string[];
  approval_required: boolean;
  approvers: string[];
  confirmation: string;
  submission: string;
  submission_error: string | null;
  reference: string | null;
  field_specs?: FieldSpec[];
}

export interface AttachmentRef {
  id: string;
  name: string;
}

const STOP_ALIASES = new Set(["other", "user", "normal", "regular", "temp", "low", "medium", "high", "critical", "urgent", "standard", "event", "office", "buy", "trip", "course", "food", "rm", "$", "€", "£", "ill", "baby", "editor", "viewer", "root", "account", "until", "temporary", "permanent", "desk", "chair", "claim"]);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mentions(text: string, term: string): boolean {
  const t = term.toLowerCase();
  return /^[\w\s-]+$/.test(t) ? new RegExp(`(^|[^a-z0-9])${esc(t)}([^a-z0-9]|$)`).test(text) : text.includes(t);
}

/** Find an option for a dropdown spec mentioned in the text. */
export function scanOption(spec: FieldSpec, lower: string, isPending: boolean): string | undefined {
  const labelWord = spec.label.toLowerCase().split(/\s+/)[0];
  const labelPresent = mentions(lower, labelWord) || mentions(lower, spec.key.replace(/_/g, " "));
  let best: { value: string; len: number } | undefined;
  for (const o of spec.options ?? []) {
    for (const term of [o.label, o.value.replace(/_/g, " "), ...(o.aliases ?? [])]) {
      const t = term.toLowerCase();
      if (!isPending && !labelPresent && (STOP_ALIASES.has(t) || t.length < 3)) continue;
      if (mentions(lower, t) && (!best || t.length > best.len)) best = { value: o.value, len: t.length };
    }
  }
  return best?.value;
}

export function cleanFreeText(text: string): string {
  let s = text
    .replace(/\[attached file:[^\]]*\]/gi, "")
    .trim()
    .replace(/^(sure|ok(ay)?|yes|yeah|well|so|um+|hmm+)[,.!\s]+/i, "")
    .replace(/^(it'?s|it is|that'?s|the reason is|my reason is|reason( is)?:?|because|it'?s because|i need it (because|for)|justification( is)?:?)\s+/i, "")
    .trim()
    .replace(/[.!\s]+$/, "");
  if (s) s = s[0].toUpperCase() + s.slice(1);
  return s;
}

const CURRENCY_NUM = /(?:([$€£])\s?(\d[\d,]*(?:\.\d+)?))|(?:(\d[\d,]*(?:\.\d+)?)\s?(usd|eur|gbp|myr|sgd|dollars?|euros?|pounds?|ringgit))\b/i;
const PHONE = /\+?\d[\d\s().-]{6,}\d/;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

export function extractFields(
  text: string,
  specs: FieldSpec[],
  snap: Pick<Snapshot, "pending_field" | "fields" | "missing_fields"> | null,
  today: string,
  opts: { attachments: AttachmentRef[]; selfId: string; initial?: boolean },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const clean = text.replace(/\[attached file:[^\]]*\]/gi, " ").trim();
  const lower = clean.toLowerCase();
  const pending = snap?.pending_field ?? null;
  const spec = (k: string) => specs.find((s) => s.key === k);
  const editable = specs.filter((s) => !s.read_only);
  const isEmptyVal = (k: string) => snap?.fields?.[k] === undefined || snap?.fields?.[k] === null || snap?.fields?.[k] === "";

  // 1. explicit "<label> is/: value" and "change the <label> to value"
  for (const s of editable) {
    if (s.type === "file") continue;
    const names = [s.label.toLowerCase(), s.key.replace(/_/g, " ")].map(esc).join("|");
    const change = new RegExp(`(?:change|update|set|make|switch)\\s+(?:the\\s+|my\\s+)?(?:${names})\\s+(?:to|as|=)\\s+(.+?)(?:[.;\\n]|$)`, "i").exec(clean);
    const labelled = new RegExp(`(?:^|[\\n,;.]\\s*|\\b(?:the|my)\\s+)(?:${names})\\s*(?::|=|\\bis\\b)\\s*(.+?)(?:[;\\n]|\\.(?:\\s|$)|$)`, "i").exec(clean);
    const m = change ?? labelled;
    if (m?.[1] && m[1].trim().length > 0) out[s.key] = s.type === "longtext" || s.type === "text" ? cleanFreeText(m[1]) : m[1].trim();
  }

  // 2. dates
  const hasLeaveDates = !!spec("start_date") && !!spec("end_date");
  const dates = extractDates(clean, today);
  if (dates.mentions.length) {
    if (hasLeaveDates && !("start_date" in out) && !("end_date" in out)) {
      const endOnly = /\b(end(s|ing)?( date)?|last day|until|till|return(ing)?( on)?|back on)\b/.test(lower) && !/\bfrom\b|\bstart/.test(lower) && dates.mentions.length === 1;
      const startOnly = /\b(start(s|ing)?( date)?|begin(s|ning)?)\b/.test(lower) && !/\b(end|last day|until|to)\b/.test(lower) && dates.mentions.length === 1;
      if (endOnly || (pending === "end_date" && dates.mentions.length === 1 && !startOnly)) out.end_date = dates.mentions[0].date;
      else if (startOnly) out.start_date = dates.mentions[0].date;
      else {
        const r = parseDateRange(clean, today);
        if (r.start) out.start_date = r.start;
        if (r.end) out.end_date = r.end;
      }
    } else if (!hasLeaveDates) {
      const dateSpecs = editable.filter((s) => s.type === "date" && !(s.key in out));
      const ds = dates.mentions.map((m) => m.date);
      if (ds.length >= 2 && dateSpecs.length >= 2) {
        const second = dateSpecs.find((s) => s.after);
        const first = dateSpecs.find((s) => s.key === second?.after) ?? dateSpecs.find((s) => s !== second);
        if (first) out[first.key] = ds[0];
        if (second) out[second.key] = ds[ds.length - 1];
      } else if (ds.length >= 1 && dateSpecs.length) {
        const byWord = dateSpecs.find((s) => s.after && /\b(expir\w*|until|till|end|ends|ending)\b/.test(lower))
          ?? dateSpecs.find((s) => s.key === pending)
          ?? dateSpecs.find((s) => isEmptyVal(s.key) && !s.after)
          ?? dateSpecs.find((s) => isEmptyVal(s.key));
        if (byWord) out[byWord.key] = ds[0];
      }
    }
  }

  // 3. dropdowns
  for (const s of editable) {
    if ((s.type !== "dropdown" && s.type !== "multiselect") || s.key in out) continue;
    const v = scanOption(s, lower, pending === s.key);
    if (v) out[s.key] = v;
  }
  if (out.expiry_date && !out.access_duration && spec("access_duration")) out.access_duration = "temporary";

  // 4. numbers
  for (const s of editable) {
    if (s.type !== "number" || s.key in out) continue;
    if (pending === s.key) {
      const m = /-?\d[\d,]*(?:\.\d+)?/.exec(clean);
      if (m) out[s.key] = m[0];
      continue;
    }
    const cur = CURRENCY_NUM.exec(clean);
    const labelWord = s.label.toLowerCase().split(/\s+/)[0];
    const near = new RegExp(`${esc(labelWord)}\\D{0,15}(\\d[\\d,]*(?:\\.\\d+)?)`).exec(lower);
    if (near) out[s.key] = near[1];
    else if (cur && isEmptyVal(s.key)) out[s.key] = cur[2] ?? cur[3];
    if (cur && spec("currency") && !("currency" in out)) {
      const sym = (cur[1] ?? cur[4] ?? "").toLowerCase();
      const v = scanOption(spec("currency")!, sym === "$" ? "usd" : sym === "€" ? "eur" : sym === "£" ? "gbp" : sym, true);
      if (v) out.currency = v;
    }
  }
  if (spec("number_of_days")) {
    const n = extractDayCount(clean);
    if (n !== undefined) out.number_of_days = n;
  }

  // 5. leave contact details and reason
  if (spec("contact_during_leave") || spec("emergency_contact")) {
    const contact = PHONE.exec(clean)?.[0] ?? EMAIL.exec(clean)?.[0];
    if (/emergency/.test(lower) && spec("emergency_contact") && !("emergency_contact" in out)) {
      const m = /emergency contact(?: is|:)?\s*(.+)$/i.exec(clean);
      if (m) out.emergency_contact = cleanFreeText(m[1]);
      else if (contact) out.emergency_contact = contact;
    } else if (contact && !("contact_during_leave" in out) && (pending === "contact_during_leave" || /\b(reach\w*|contact\w*|call|phone|email|text|whatsapp|mobile)\b/.test(lower))) {
      out.contact_during_leave = contact;
    } else if (pending === "emergency_contact" && contact && !("emergency_contact" in out)) {
      out.emergency_contact = cleanFreeText(clean);
    }
    if (pending === "contact_during_leave" && /\b(not reachable|unreachable|no contact|offline|none|n\/a|won'?t be (reachable|available))\b/.test(lower)) {
      out.contact_during_leave = "Not reachable during leave";
    }
  }
  if (spec("reason") && !("reason" in out)) {
    const m = /\b(?:because(?: of)?|reason(?: is|:)|due to|for (?=(?:a|an|my|the|our|some)\b))\s*(.{3,}?)(?:[.;!\n]|,\s*(?:from|on|starting)|$)/i.exec(clean);
    if (m && !/^(leave|annual|sick|the dates?|next|this)\b/i.test(m[1]) && !/\b(days?|leave)\s*$/i.test(m[1])) {
      const reason = cleanFreeText(m[1].replace(/,?\s*(?:and\s+)?(?:i'?m\s+|i am\s+)?(?:reachable|contactable|call me|contact me|reach me|my (?:phone|number|mobile|email)).*$/i, "").replace(PHONE, "").replace(EMAIL, ""));
      if (reason.length >= 3) out.reason = reason;
    }
  }
  if (spec("business_justification") && !("business_justification" in out) && pending !== "business_justification") {
    const m = /\b(?:because|so that|so i can|in order to|for (?=(?:the|a|an|our|my)\b))\s*(.{15,}?)(?:[.;!\n]|$)/i.exec(clean);
    if (m) out.business_justification = cleanFreeText(m[1]);
  }

  // 6. someone else's employee id => let the engine reject it (security)
  const other = /\b([EMA]\d{4})\b/i.exec(clean);
  if (other && other[1].toUpperCase() !== opts.selfId && spec("employee_id")) out.employee_id = other[1].toUpperCase();

  // 7. attachments
  if (opts.attachments.length) {
    const fileSpec = specs.find((s) => s.type === "file" && s.key === pending) ?? specs.find((s) => s.type === "file" && (snap?.missing_fields ?? []).includes(s.key)) ?? specs.find((s) => s.type === "file");
    if (fileSpec) out[fileSpec.key] = opts.attachments[0].id;
  }

  // 8. free-text answer to the pending question
  const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
  const substantive = Object.keys(out).filter((k) => k !== "number_of_days" && !same(out[k], snap?.fields?.[k]));
  if (pending && !opts.initial && !(pending in out) && substantive.length === 0) {
    const ps = spec(pending);
    if (ps && !ps.read_only && ps.type !== "file") {
      const value = ps.type === "text" || ps.type === "longtext" || ps.type === "email" ? cleanFreeText(clean) : clean;
      if (value) out[pending] = value;
    }
  }
  return out;
}
