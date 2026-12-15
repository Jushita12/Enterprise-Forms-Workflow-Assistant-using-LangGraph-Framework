import type { Issue } from "../forms/rules/index.js";

/** Ordered workflow stages. The engine moves between them deterministically from structured state. */
export const STAGES = [
  "intent_detection",
  "employee_retrieval",
  "form_collection",
  "validation",
  "awaiting_confirmation",
  "submitting",
  "pending_approval",
  "info_requested",
  "completed",
  "rejected",
  "failed",
  "cancelled",
] as const;
export type Stage = (typeof STAGES)[number];

export const PRE_SUBMISSION: Stage[] = ["intent_detection", "employee_retrieval", "form_collection", "validation", "awaiting_confirmation", "failed"];
export const TERMINAL: Stage[] = ["completed", "rejected", "cancelled"];

export type WorkflowStatus = "active" | "paused" | "completed" | "failed" | "cancelled";

export function statusForStage(stage: Stage): WorkflowStatus {
  switch (stage) {
    case "pending_approval":
    case "info_requested":
      return "paused";
    case "completed":
    case "rejected":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "active";
  }
}

export interface ApprovalStepView {
  approverId: string;
  approverName: string;
  approverRole: string;
  reason: string;
}

export interface WorkflowState {
  workflowId: string;
  conversationId: string | null;
  employeeId: string;
  formId: string;
  formName: string;
  workflowType: "leave" | "business";
  stage: Stage;
  fields: Record<string, unknown>;
  fieldSources: Record<string, "profile" | "user" | "edit" | "computed">;
  missingFields: string[];
  requiredFields: string[];
  visibleFields: string[];
  pendingField: string | null;
  nextQuestion: string | null;
  validationErrors: Issue[];
  warnings: Issue[];
  approval: {
    required: boolean;
    steps: ApprovalStepView[];
    requested: boolean;
    requestError?: string | null;
  };
  policyInfo: Record<string, unknown>;
  meta: Record<string, unknown>;
  confirmation: {
    status: "none" | "requested" | "confirmed";
    fingerprint: string | null;
    confirmedAt?: string | null;
    method?: "button" | "message" | null;
  };
  submission: {
    status: "not_submitted" | "submitting" | "submitted" | "failed";
    idempotencyKey: string | null;
    attempts: number;
    lastError?: string | null;
    retryable?: boolean;
    submittedAt?: string | null;
  };
  applicationId: string | null;
  reference: string | null;
  lastTool: string | null;
  counters: {
    userTurns: number;
    clarificationTurns: number;
    validationErrors: number;
    retries: number;
    toolCalls: number;
    steps: number;
  };
  createdAt: string;
  updatedAt: string;
}
