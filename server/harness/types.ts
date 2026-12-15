import type { z } from "zod";
import type { Employee } from "../services/employees.js";
import type { WorkflowState } from "../workflow/state.js";

/** Per-run counters the harness uses for execution limits and loop protection. */
export interface RunStats {
  steps: number;
  toolCalls: number;
  signatures: Map<string, number>;
  retries: number;
}

export interface ToolContext {
  employee: Employee;
  conversationId: string;
  runId: string | null;
  stats: RunStats;
  /** Current active workflow for the conversation (always read fresh from the store). */
  getWorkflow(): WorkflowState | null;
}

export interface ToolOutput {
  /** Short human-readable summary returned to the model. */
  summary: string;
  /** Structured result (logged, shown in traces, parsed by the demo model). */
  data: Record<string, unknown>;
}

export interface ToolDefinition<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  label: string;
  description: string;
  input: S;
  /** Permission string the employee must hold, checked by the harness before execution. */
  permission?: string;
  /** Extra authorisation logic (e.g. "only your own records"). Throw an AppError to deny. */
  authorize?: (ctx: ToolContext, args: z.infer<S>) => void;
  requires?: {
    activeWorkflow?: boolean;
    workflowType?: "leave" | "business";
    /** Sensitive operation: needs recorded human confirmation of the current form version. */
    confirmation?: boolean;
  };
  /** Mutating operations are recorded as side effects in the audit trail. */
  mutating?: boolean;
  timeoutMs?: number;
  /** Set false for operations that must never be retried automatically. */
  retryable?: boolean;
  handler: (ctx: ToolContext, args: z.infer<S>) => Promise<ToolOutput>;
}

export const defineTool = <S extends z.ZodTypeAny>(def: ToolDefinition<S>) => def as unknown as ToolDefinition;
