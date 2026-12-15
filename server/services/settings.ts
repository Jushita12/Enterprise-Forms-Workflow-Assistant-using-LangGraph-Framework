import { z } from "zod";
import { getDb, json } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { validationError } from "../lib/errors.js";

export const AgentSettingsSchema = z.object({
  mode: z.enum(["auto", "llm", "demo"]),
  provider: z.string().min(1),
  model: z.string().min(1),
  temperature: z.number().min(0).max(2),
  maxSteps: z.number().int().min(1).max(30),
  maxToolCallsPerRun: z.number().int().min(1).max(60),
  retryLimit: z.number().int().min(0).max(5),
  toolTimeoutMs: z.number().int().min(100).max(120000),
  runTimeoutMs: z.number().int().min(1000).max(600000),
  contextMessages: z.number().int().min(4).max(200),
});
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;

export const FAILURE_TYPES = [
  "timeout",
  "unavailable",
  "invalid_response",
  "permission_denied",
  "database_failure",
  "timeout_after_success",
  "approval_unavailable",
] as const;
export const SIM_TARGETS = ["any", "submission", "leave_balance", "approval", "profile", "draft"] as const;

export const SimulationSettingsSchema = z.object({
  enabled: z.boolean(),
  failureType: z.enum(FAILURE_TYPES),
  probability: z.number().min(0).max(1),
  target: z.enum(SIM_TARGETS),
  slowResponseMs: z.number().int().min(0).max(60000),
  /** Fail this many consecutive calls, then let one succeed. 0 = fail every time. */
  maxConsecutiveFailures: z.number().int().min(0).max(20),
});
export type SimulationSettings = z.infer<typeof SimulationSettingsSchema>;

export const DevSettingsSchema = z.object({
  showTrace: z.boolean(),
  showTokens: z.boolean(),
  showTiming: z.boolean(),
  detailedLogging: z.boolean(),
});

export const LeaveTypePolicySchema = z.object({
  label: z.string(),
  requiresBalance: z.boolean(),
  allowPastDays: z.number().int().min(0),
  alwaysRequiresApproval: z.boolean(),
  attachmentRequiredOverDays: z.number().nullable(),
  requiresEmergencyContact: z.boolean().optional(),
  exemptFromThreshold: z.boolean().optional(),
});
export const LeavePolicySchema = z.object({
  weekendDays: z.array(z.number().int().min(0).max(6)),
  excludeWeekends: z.boolean(),
  excludePublicHolidays: z.boolean(),
  maxConsecutiveDays: z.number().int().min(1),
  emergencyContactRequiredOverDays: z.number().int().min(0),
  approvalThresholdDays: z.number().min(0),
  types: z.record(z.string(), LeaveTypePolicySchema),
});
export type LeavePolicy = z.infer<typeof LeavePolicySchema>;

export const HolidaysSchema = z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), name: z.string() }));
export const ApproversSchema = z.record(z.string(), z.string());

const schemas = {
  agent: AgentSettingsSchema,
  simulation: SimulationSettingsSchema,
  dev: DevSettingsSchema,
  leave_policy: LeavePolicySchema,
  holidays: HolidaysSchema,
  approvers: ApproversSchema,
} as const;
export type SettingsKey = keyof typeof schemas;
export type SettingsMap = { [K in SettingsKey]: z.infer<(typeof schemas)[K]> };

export const settingsService = {
  get<K extends SettingsKey>(key: K): SettingsMap[K] {
    const row = getDb().prepare("SELECT value FROM settings WHERE key=?").get(key) as { value: string } | undefined;
    return json.parse(row?.value, undefined as unknown as SettingsMap[K]);
  },
  all(): SettingsMap {
    const out = {} as Record<string, unknown>;
    for (const k of Object.keys(schemas) as SettingsKey[]) out[k] = this.get(k);
    return out as SettingsMap;
  },
  update<K extends SettingsKey>(key: K, value: unknown): SettingsMap[K] {
    const schema = schemas[key];
    if (!schema) throw validationError(`Unknown settings group: ${key}`);
    const current = this.get(key) as unknown;
    const merged = Array.isArray(value) || typeof value !== "object" || value === null || Array.isArray(current)
      ? value
      : { ...(current as object), ...(value as object) };
    const parsed = schema.safeParse(merged);
    if (!parsed.success) throw validationError(`Invalid ${key} settings: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    getDb()
      .prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
      .run(key, JSON.stringify(parsed.data), clock.nowIso());
    return parsed.data as SettingsMap[K];
  },
};
