import type { FormTemplate } from "../types.js";
import type { Employee } from "../../services/employees.js";
import type { ISODate } from "../../lib/dates.js";

export interface Issue {
  field?: string;
  code: string;
  message: string;
}

export interface RuleContext {
  template: FormTemplate;
  employee: Employee;
  fields: Record<string, unknown>;
  today: ISODate;
  applicationId: string | null;
  meta: Record<string, unknown>;
}

export interface RuleResult {
  computed?: Record<string, unknown>;
  requiredFields?: string[];
  errors?: Issue[];
  warnings?: Issue[];
  approvals?: Array<{ approver: string; reason: string }>;
  info?: Record<string, unknown>;
}

export type RulePlugin = (ctx: RuleContext) => RuleResult;
