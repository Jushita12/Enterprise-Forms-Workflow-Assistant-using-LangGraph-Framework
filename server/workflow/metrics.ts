import { getDb, json } from "../db/database.js";
import type { WorkflowState } from "./state.js";
import { statusForStage } from "./state.js";

export interface WorkflowMetrics {
  workflowId: string;
  formId: string;
  employeeId: string;
  stage: string;
  status: string;
  totalExecutionMs: number;
  avgResponseMs: number;
  wallClockMs: number;
  agentRuns: number;
  agentSteps: number;
  toolCalls: number;
  blockedToolCalls: number;
  retries: number;
  validationErrors: number;
  clarificationTurns: number;
  inputTokens: number;
  outputTokens: number;
  completionStatus: "in_progress" | "submitted" | "completed" | "rejected" | "failed" | "cancelled" | "paused";
  recoveryStatus: "none" | "recovered" | "unrecovered";
  submissionStatus: string;
  reference: string | null;
  createdAt: string;
  updatedAt: string;
}

export function computeWorkflowMetrics(state: WorkflowState): WorkflowMetrics {
  const db = getDb();
  const runs = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(duration_ms),0) total, COALESCE(AVG(duration_ms),0) avg, COALESCE(SUM(steps),0) steps, COALESCE(SUM(input_tokens),0) it, COALESCE(SUM(output_tokens),0) ot FROM agent_runs WHERE workflow_id=?").get(state.workflowId) as any;
  const tools = db.prepare("SELECT COUNT(*) FILTER (WHERE status!='blocked') calls, COUNT(*) FILTER (WHERE status='blocked') blocked, COALESCE(SUM(CASE WHEN attempts>1 THEN attempts-1 ELSE 0 END),0) retries, COUNT(*) FILTER (WHERE status IN ('error','timeout')) errors FROM tool_executions WHERE workflow_id=?").get(state.workflowId) as any;
  const failedStages = (db.prepare("SELECT COUNT(*) n FROM workflow_stages WHERE workflow_id=? AND status='failed' AND stage IN ('submitting','approval_requested')").get(state.workflowId) as any).n;
  const hadFailure = tools.errors > 0 || failedStages > 0 || state.submission.attempts > 1;
  const status = statusForStage(state.stage);
  const completion: WorkflowMetrics["completionStatus"] =
    state.stage === "completed" ? "completed" : state.stage === "rejected" ? "rejected" : state.stage === "cancelled" ? "cancelled" : state.stage === "failed" ? "failed"
      : status === "paused" ? "paused" : state.submission.status === "submitted" ? "submitted" : "in_progress";
  const recovered = hadFailure && (state.submission.status === "submitted" || (state.approval.requested && failedStages > 0));
  return {
    workflowId: state.workflowId,
    formId: state.formId,
    employeeId: state.employeeId,
    stage: state.stage,
    status,
    totalExecutionMs: Math.round(runs.total),
    avgResponseMs: Math.round(runs.avg),
    wallClockMs: Date.parse(state.updatedAt) - Date.parse(state.createdAt),
    agentRuns: runs.n,
    agentSteps: runs.steps,
    toolCalls: tools.calls,
    blockedToolCalls: tools.blocked,
    retries: Math.max(tools.retries, state.counters.retries),
    validationErrors: state.counters.validationErrors,
    clarificationTurns: state.counters.clarificationTurns,
    inputTokens: runs.it,
    outputTokens: runs.ot,
    completionStatus: completion,
    recoveryStatus: !hadFailure ? "none" : recovered ? "recovered" : "unrecovered",
    submissionStatus: state.submission.status,
    reference: state.reference,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
}

export function storeMetrics(state: WorkflowState): WorkflowMetrics {
  const m = computeWorkflowMetrics(state);
  getDb().prepare("UPDATE workflows SET metrics=? WHERE id=?").run(JSON.stringify(m), state.workflowId);
  return m;
}

export function allWorkflowMetrics(): WorkflowMetrics[] {
  return (getDb().prepare("SELECT state FROM workflows ORDER BY created_at DESC").all() as Array<{ state: string }>).map((r) => computeWorkflowMetrics(json.parse<WorkflowState>(r.state, null as never)));
}

export function metricsSummary() {
  const all = allWorkflowMetrics();
  const finished = all.filter((m) => m.completionStatus !== "in_progress");
  const succeeded = all.filter((m) => m.submissionStatus === "submitted");
  const failed = all.filter((m) => m.completionStatus === "failed");
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);
  const byKey = <K extends string>(xs: WorkflowMetrics[], f: (m: WorkflowMetrics) => K) => xs.reduce<Record<string, number>>((acc, m) => ((acc[f(m)] = (acc[f(m)] ?? 0) + 1), acc), {});
  const failureRows = getDb()
    .prepare(`SELECT tool_name, COALESCE(error,'unknown') error, COUNT(*) n FROM tool_executions WHERE status IN ('error','timeout','blocked') GROUP BY tool_name, substr(error,1,60) ORDER BY n DESC LIMIT 12`)
    .all() as Array<{ tool_name: string; error: string; n: number }>;
  return {
    totalWorkflows: all.length,
    finishedWorkflows: finished.length,
    successRate: all.length ? Math.round((succeeded.length / all.length) * 1000) / 10 : 0,
    failureRate: all.length ? Math.round((failed.length / all.length) * 1000) / 10 : 0,
    avgCompletionMs: avg(succeeded.map((m) => m.totalExecutionMs)),
    avgResponseMs: avg(all.filter((m) => m.agentRuns > 0).map((m) => m.avgResponseMs)),
    avgToolCalls: avg(all.map((m) => m.toolCalls)),
    avgClarificationTurns: avg(all.map((m) => m.clarificationTurns)),
    recovered: all.filter((m) => m.recoveryStatus === "recovered").length,
    completionBreakdown: byKey(all, (m) => m.completionStatus),
    byForm: byKey(all, (m) => m.formId),
    failureBreakdown: failureRows,
  };
}
