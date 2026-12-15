import type { Condition, FormTemplate } from "./types.js";
import type { Employee } from "../services/employees.js";

export function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
}

/** Evaluate a configured condition against the current field values and employee profile. */
export function evaluateCondition(
  cond: Condition | undefined,
  fields: Record<string, unknown>,
  template: FormTemplate,
  employee?: Employee,
): boolean {
  if (!cond) return true;
  if ("all" in cond) return cond.all.every((c) => evaluateCondition(c, fields, template, employee));
  if ("any" in cond) return cond.any.some((c) => evaluateCondition(c, fields, template, employee));
  if ("profile" in cond) {
    const v = employee ? (employee as unknown as Record<string, unknown>)[cond.profile] : undefined;
    return cond.op === "truthy" ? !!v : v === cond.value;
  }
  const v = fields[cond.field];
  switch (cond.op) {
    case "truthy": return !isEmpty(v) && v !== false;
    case "falsy": return isEmpty(v) || v === false;
    case "eq": return v === cond.value;
    case "neq": return v !== cond.value;
    case "gt": return typeof v === "number" && v > (cond.value as number);
    case "gte": return typeof v === "number" && v >= (cond.value as number);
    case "lt": return typeof v === "number" && v < (cond.value as number);
    case "lte": return typeof v === "number" && v <= (cond.value as number);
    case "in": return (cond.value as Array<string | number>).includes(v as string);
    case "notIn": return !isEmpty(v) && !(cond.value as Array<string | number>).includes(v as string);
    case "optionFlag": {
      const field = template.fields.find((f) => f.key === cond.field);
      const opt = field?.options?.find((o) => o.value === v);
      return !!opt?.flags?.includes(cond.value);
    }
  }
}
