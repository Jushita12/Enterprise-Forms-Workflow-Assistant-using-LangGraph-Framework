import { getDb } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { settingsService } from "../services/settings.js";

export interface LogEvent {
  runId?: string | null;
  conversationId?: string | null;
  workflowId?: string | null;
  employeeId?: string | null;
  stage?: string | null;
  eventType: string;
  toolName?: string | null;
  status?: "info" | "success" | "error" | "blocked" | "warning" | "started";
  durationMs?: number | null;
  error?: string | null;
  data?: unknown;
}

const SENSITIVE_KEY = /(phone|contact|emergency|email|password|token|api_?key|secret|receipt|attachment)/i;
const PHONE = /\+?\d[\d\s().-]{6,}\d/g;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;

function mask(s: string): string {
  return s.replace(EMAIL, (m) => m[0] + "***@" + m.split("@")[1]).replace(PHONE, (m) => "•••• " + m.replace(/\D/g, "").slice(-4));
}

/** Redact sensitive values before they reach the log store. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (typeof value === "string") return mask(value).slice(0, 4000);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(k) && v !== null && v !== undefined && typeof v !== "boolean") {
        out[k] = typeof v === "string" ? mask(v) === v ? "[redacted]" : mask(v) : "[redacted]";
      } else out[k] = redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function logEvent(e: LogEvent): void {
  try {
    const detailed = settingsService.get("dev")?.detailedLogging ?? true;
    getDb()
      .prepare(`INSERT INTO execution_logs (ts,run_id,conversation_id,workflow_id,employee_id,stage,event_type,tool_name,status,duration_ms,error,data)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        clock.nowIso(), e.runId ?? null, e.conversationId ?? null, e.workflowId ?? null, e.employeeId ?? null, e.stage ?? null,
        e.eventType, e.toolName ?? null, e.status ?? "info", e.durationMs ?? null, e.error ?? null,
        e.data === undefined || !detailed ? null : JSON.stringify(redact(e.data)),
      );
  } catch (err) {
    // Logging must never break the request path.
    console.error("[log] failed to write event", e.eventType, err);
  }
}
