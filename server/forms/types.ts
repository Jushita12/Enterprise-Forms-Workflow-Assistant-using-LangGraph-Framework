import { z } from "zod";

/**
 * Form template schema. Templates are pure configuration (JSON) and are stored
 * in SQLite. The agent never hardcodes fields: it reads them from here.
 */

export const FIELD_TYPES = [
  "text",
  "longtext",
  "number",
  "date",
  "daterange",
  "dropdown",
  "multiselect",
  "checkbox",
  "file",
  "email",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export type Condition =
  | { field: string; op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte"; value: string | number | boolean }
  | { field: string; op: "in" | "notIn"; value: Array<string | number> }
  | { field: string; op: "truthy" | "falsy" }
  | { field: string; op: "optionFlag"; value: string }
  | { profile: string; op: "eq" | "truthy"; value?: string | number | boolean }
  | { all: Condition[] }
  | { any: Condition[] };

export const ConditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ field: z.string(), op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte"]), value: z.union([z.string(), z.number(), z.boolean()]) }),
    z.object({ field: z.string(), op: z.enum(["in", "notIn"]), value: z.array(z.union([z.string(), z.number()])) }),
    z.object({ field: z.string(), op: z.enum(["truthy", "falsy"]) }),
    z.object({ field: z.string(), op: z.literal("optionFlag"), value: z.string() }),
    z.object({ profile: z.string(), op: z.enum(["eq", "truthy"]), value: z.union([z.string(), z.number(), z.boolean()]).optional() }),
    z.object({ all: z.array(ConditionSchema) }),
    z.object({ any: z.array(ConditionSchema) }),
  ]),
);

export const FieldOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  /** Free-form flags, e.g. "sensitive" for systems that need extra approval. */
  flags: z.array(z.string()).optional(),
  /** Extra words that should map to this option when parsing free text. */
  aliases: z.array(z.string()).optional(),
});
export type FieldOption = z.infer<typeof FieldOptionSchema>;

export const FieldSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]*$/),
  label: z.string(),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().default(false),
  /** Field is only shown/collected when the condition holds. */
  showWhen: ConditionSchema.optional(),
  /** Field becomes required when the condition holds. */
  requiredWhen: ConditionSchema.optional(),
  /** Question the assistant asks to collect this field. */
  prompt: z.string(),
  help: z.string().optional(),
  options: z.array(FieldOptionSchema).optional(),
  /** Value comes from the employee profile (e.g. "id", "name", "department"). */
  profileSource: z.string().optional(),
  /** Value is computed by a rule plugin; users cannot set it. */
  computed: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  /** Mask in logs. */
  sensitive: z.boolean().optional(),
  validation: z
    .object({
      min: z.number().optional(),
      max: z.number().optional(),
      minLength: z.number().optional(),
      maxLength: z.number().optional(),
      pattern: z.string().optional(),
      patternMessage: z.string().optional(),
      notInPast: z.boolean().optional(),
      afterField: z.string().optional(),
    })
    .optional(),
});
export type FieldDef = z.infer<typeof FieldSchema>;

export const ApprovalRuleSchema = z.object({
  id: z.string(),
  when: ConditionSchema,
  reason: z.string(),
  /** "manager" resolves to the employee's manager; other values map to configured role approvers. */
  approver: z.string(),
});
export type ApprovalRule = z.infer<typeof ApprovalRuleSchema>;

export const TemplateSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  name: z.string(),
  description: z.string(),
  category: z.string(),
  version: z.number().int().default(1),
  icon: z.string().optional(),
  /** Permission an employee must hold to use this form. */
  permission: z.string(),
  /** Workflow type controls which rule plugins and submit tool are used. */
  workflowType: z.enum(["leave", "business"]),
  fields: z.array(FieldSchema).min(1),
  approvalRules: z.array(ApprovalRuleSchema).default([]),
  /** Named rule plugins (see server/forms/rules). */
  rules: z.array(z.string()).default([]),
  submission: z.object({
    destination: z.string(),
    referencePrefix: z.string().regex(/^[A-Z]{2,4}$/),
  }),
  intent: z.object({
    keywords: z.array(z.string()).default([]),
    examples: z.array(z.string()).default([]),
  }),
});
export type FormTemplate = z.infer<typeof TemplateSchema>;
export type FormTemplateInput = z.input<typeof TemplateSchema>;
