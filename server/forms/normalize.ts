import type { FieldDef } from "./types.js";
import { isISODate, type ISODate } from "../lib/dates.js";
import { parseSingleDate } from "../lib/dateParse.js";
import { attachmentService } from "../services/attachments.js";

export type NormalizeResult = { ok: true; value: unknown } | { ok: false; error: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Find a dropdown option mentioned in free text (value, label or alias). Longest match wins. */
export function matchOption(field: FieldDef, raw: string): string | undefined {
  const text = raw.toLowerCase().trim();
  const opts = field.options ?? [];
  for (const o of opts) if (o.value.toLowerCase() === text || o.label.toLowerCase() === text) return o.value;
  let best: { value: string; len: number } | undefined;
  for (const o of opts) {
    for (const term of [o.label, o.value.replace(/_/g, " "), ...(o.aliases ?? [])]) {
      const t = term.toLowerCase();
      const re = /^[\w\s-]+$/.test(t) ? new RegExp(`(^|[^a-z0-9])${escape(t)}([^a-z0-9]|$)`) : new RegExp(escape(t));
      if (re.test(text) && (!best || t.length > best.len)) best = { value: o.value, len: t.length };
    }
  }
  return best?.value;
}

export function parseNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string") return undefined;
  const m = /-?\d[\d,]*(?:\.\d+)?/.exec(raw.replace(/\s/g, ""));
  if (!m) return undefined;
  const n = Number(m[0].replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** Convert a raw value (from the model, the UI or free text) to the canonical stored form. */
export function normalizeValue(field: FieldDef, raw: unknown, ctx: { today: ISODate; employeeId: string }): NormalizeResult {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) return { ok: true, value: null };
  switch (field.type) {
    case "text":
    case "longtext": {
      const s = String(raw).trim().replace(/\s+/g, field.type === "text" ? " " : " ");
      return { ok: true, value: s };
    }
    case "email": {
      const s = String(raw).trim();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? { ok: true, value: s.toLowerCase() } : { ok: false, error: `"${s}" is not a valid email address.` };
    }
    case "number": {
      const n = parseNumber(raw);
      return n === undefined ? { ok: false, error: `${field.label} must be a number.` } : { ok: true, value: n };
    }
    case "date": {
      const s = String(raw);
      const d = isISODate(s) ? s : parseSingleDate(s, ctx.today);
      return d ? { ok: true, value: d } : { ok: false, error: `I couldn't read "${s}" as a date for ${field.label}.` };
    }
    case "daterange": {
      if (typeof raw === "object" && raw && "start" in raw && "end" in raw) {
        const { start, end } = raw as { start: string; end: string };
        if (isISODate(start) && isISODate(end)) return { ok: true, value: { start, end } };
      }
      return { ok: false, error: `${field.label} needs a start and end date.` };
    }
    case "dropdown": {
      const v = matchOption(field, String(raw));
      if (v) return { ok: true, value: v };
      return { ok: false, error: `"${raw}" is not a valid ${field.label.toLowerCase()}. Options: ${(field.options ?? []).map((o) => o.label).join(", ")}.` };
    }
    case "multiselect": {
      const parts = Array.isArray(raw) ? raw.map(String) : String(raw).split(/,|\band\b/);
      const vals = parts.map((p) => matchOption(field, p)).filter((v): v is string => !!v);
      return vals.length ? { ok: true, value: [...new Set(vals)] } : { ok: false, error: `None of those match the options for ${field.label}.` };
    }
    case "checkbox": {
      if (typeof raw === "boolean") return { ok: true, value: raw };
      const s = String(raw).toLowerCase();
      if (/^(y|yes|true|1|checked|on)$/.test(s)) return { ok: true, value: true };
      if (/^(n|no|false|0|unchecked|off)$/.test(s)) return { ok: true, value: false };
      return { ok: false, error: `${field.label} must be yes or no.` };
    }
    case "file": {
      const id = String(raw).trim();
      try {
        const a = attachmentService.assertOwned(ctx.employeeId, id);
        return { ok: true, value: { id: a.id, filename: a.filename, size: a.size } };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : "Invalid attachment" };
      }
    }
  }
}

export function displayValue(field: FieldDef, value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  if (field.type === "dropdown") return field.options?.find((o) => o.value === value)?.label ?? String(value);
  if (field.type === "multiselect" && Array.isArray(value)) return value.map((v) => field.options?.find((o) => o.value === v)?.label ?? v).join(", ");
  if (field.type === "checkbox") return value ? "Yes" : "No";
  if (field.type === "file" && typeof value === "object") return (value as { filename: string }).filename;
  if (field.type === "daterange" && typeof value === "object") return `${(value as any).start} to ${(value as any).end}`;
  return String(value);
}
