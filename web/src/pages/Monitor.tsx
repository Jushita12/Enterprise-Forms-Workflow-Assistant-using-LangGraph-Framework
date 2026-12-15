import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, Check, Download, RefreshCw, X, CircleDot } from "lucide-react";
import { api, getEmployeeId } from "../lib/api";
import { navigate, useSession } from "../lib/session";
import { fmtDateTime, fmtTime, ms, sentence } from "../lib/format";
import { Button, Card, cx, Drawer, Empty, Spinner, Stat, StatusBadge, Table } from "../components/ui";

interface Row {
  id: string; conversationId: string | null; employeeId: string; employeeName: string; formId: string; formName: string; stage: string; status: string; reference: string | null;
  createdAt: string; updatedAt: string; lastError: string | null;
  metrics: { totalExecutionMs: number; toolCalls: number; retries: number; clarificationTurns: number; validationErrors: number; recoveryStatus: string; agentSteps: number; inputTokens: number; outputTokens: number; avgResponseMs: number; wallClockMs: number; completionStatus: string };
}
interface Summary {
  totalWorkflows: number; successRate: number; failureRate: number; avgCompletionMs: number; avgResponseMs: number; avgToolCalls: number; avgClarificationTurns: number; recovered: number;
  completionBreakdown: Record<string, number>; byForm: Record<string, number>; failureBreakdown: Array<{ tool_name: string; error: string; n: number }>;
}
interface Detail {
  state: any;
  metrics: Row["metrics"] & Record<string, any>;
  stages: Array<{ id: number; stage: string; status: string; detail: string | null; error: string | null; at: string; duration_ms: number | null }>;
  runs: Array<{ id: string; status: string; steps: number; tool_calls: number; duration_ms: number; started_at: string; model: string; input_tokens: number; output_tokens: number; error: string | null }>;
  tools: Array<{ id: string; tool_name: string; status: string; attempts: number; duration_ms: number; started_at: string; error: string | null }>;
}

const TABS = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "paused", label: "Pending approval" },
  { id: "completed", label: "Completed" },
  { id: "failed", label: "Failed" },
  { id: "cancelled", label: "Cancelled" },
];

const BAR_COLORS: Record<string, string> = { completed: "bg-emerald-500", submitted: "bg-sky-500", paused: "bg-violet-500", in_progress: "bg-brand-500", rejected: "bg-amber-500", failed: "bg-red-500", cancelled: "bg-slate-400" };

async function download(format: "csv" | "json") {
  const res = await fetch(`/api/admin/metrics/export?format=${format}`, { headers: { "x-employee-id": getEmployeeId() ?? "" } });
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `workflow-metrics.${format}`;
  a.click();
}

export function WorkflowTrace({ stages }: { stages: Detail["stages"] }) {
  return (
    <ol className="flex flex-wrap items-center gap-y-3">
      {stages.map((s, i) => (
        <li key={s.id} className="flex items-center">
          <div className={cx("rounded-lg border px-2.5 py-1.5 text-xs", s.status === "failed" ? "border-red-200 bg-red-50 text-red-800" : s.status === "active" ? "border-sky-200 bg-sky-50 text-sky-800" : "border-emerald-200 bg-emerald-50 text-emerald-800")} title={[s.detail, s.error].filter(Boolean).join("\n")}>
            <span className="flex items-center gap-1 font-medium">
              {s.status === "failed" ? <X className="size-3" /> : s.status === "active" ? <CircleDot className="size-3" /> : <Check className="size-3" />}
              {sentence(s.stage)}
            </span>
            <span className="block text-[10px] opacity-70">{fmtTime(s.at)}{s.duration_ms ? ` · ${ms(s.duration_ms)}` : ""}</span>
          </div>
          {i < stages.length - 1 && <ArrowRight className="mx-1 size-3.5 text-slate-300" />}
        </li>
      ))}
    </ol>
  );
}

export function Monitor({ workflowId }: { workflowId?: string }) {
  const { toast } = useSession();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [tab, setTab] = useState("all");
  const [detail, setDetail] = useState<Detail | null>(null);

  const load = () => Promise.all([api<Row[]>("/admin/workflows").then(setRows), api<Summary>("/admin/metrics").then(setSummary)]).catch((e) => toast(e.message, "error"));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (workflowId) api<Detail>(`/admin/workflows/${workflowId}`).then(setDetail).catch((e) => toast(e.message, "error"));
    else setDetail(null);
  }, [workflowId, toast]);

  const shown = useMemo(() => (rows ?? []).filter((r) => tab === "all" || r.status === tab), [rows, tab]);
  const total = summary ? Object.values(summary.completionBreakdown).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Workflow monitor</h1>
          <p className="mt-1 text-sm text-slate-500">Every form workflow, its current stage, execution history and performance metrics.</p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" onClick={load} icon={<RefreshCw className="size-3.5" />}>Refresh</Button>
          <Button size="sm" onClick={() => download("csv")} icon={<Download className="size-3.5" />}>Export CSV</Button>
          <Button size="sm" onClick={() => download("json")} icon={<Download className="size-3.5" />}>Export JSON</Button>
        </div>
      </div>

      {summary && (
        <>
          <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
            <Stat label="Workflows" value={summary.totalWorkflows} />
            <Stat label="Successful" value={`${summary.successRate}%`} tone="emerald" hint="reached submission" />
            <Stat label="Failed" value={`${summary.failureRate}%`} tone="red" hint={`${summary.recovered} recovered after errors`} />
            <Stat label="Avg completion time" value={ms(summary.avgCompletionMs)} hint="agent time, submitted ones" />
            <Stat label="Avg tool calls" value={summary.avgToolCalls} />
            <Stat label="Avg clarification turns" value={summary.avgClarificationTurns} />
          </div>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Completion breakdown">
              <div className="flex h-3 overflow-hidden rounded-full bg-slate-100">
                {Object.entries(summary.completionBreakdown).map(([k, v]) => <div key={k} className={BAR_COLORS[k] ?? "bg-slate-300"} style={{ width: `${(v / Math.max(1, total)) * 100}%` }} title={`${k}: ${v}`} />)}
              </div>
              <ul className="mt-3 grid grid-cols-2 gap-1.5 text-sm">
                {Object.entries(summary.completionBreakdown).map(([k, v]) => (
                  <li key={k} className="flex items-center gap-2"><span className={cx("size-2.5 rounded-sm", BAR_COLORS[k] ?? "bg-slate-300")} />{sentence(k)} <span className="ml-auto tabular-nums text-slate-500">{v}</span></li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-slate-500">Average response time per message: {ms(summary.avgResponseMs)}</p>
            </Card>
            <Card title="Failure breakdown" padded={false}>
              {summary.failureBreakdown.length === 0 ? <Empty title="No failed or blocked tool calls" /> : (
                <Table head={["Tool", "Error", "Count"]}>
                  {summary.failureBreakdown.map((f, i) => (
                    <tr key={i}><td className="px-4 py-2 font-mono text-xs">{f.tool_name}</td><td className="max-w-xs truncate px-4 py-2 text-xs text-slate-600" title={f.error}>{f.error}</td><td className="px-4 py-2 tabular-nums">{f.n}</td></tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        </>
      )}

      <Card padded={false}>
        <div className="flex flex-wrap gap-1 border-b border-slate-100 px-4 py-2.5">
          {TABS.map((t) => (
            <button key={t.id} onClick={() => setTab(t.id)} className={cx("rounded-md px-3 py-1.5 text-sm", tab === t.id ? "bg-slate-900 font-medium text-white" : "text-slate-600 hover:bg-slate-100")}>
              {t.label} <span className="ml-1 text-xs opacity-60">{t.id === "all" ? rows?.length ?? 0 : (rows ?? []).filter((r) => r.status === t.id).length}</span>
            </button>
          ))}
        </div>
        {!rows ? <div className="p-8"><Spinner /></div> : (
          <Table head={["Workflow", "Employee", "Form", "Stage", "Status", "Tools", "Agent time", "Updated"]} empty={shown.length === 0 ? <Empty title="No workflows in this view" /> : null}>
            {shown.map((r) => (
              <tr key={r.id} className="cursor-pointer hover:bg-slate-50" onClick={() => navigate(`monitor/${r.id}`)}>
                <td className="px-4 py-2.5"><p className="font-mono text-[11px] text-slate-700">{r.id}</p><p className="font-mono text-[10px] text-slate-400">{r.conversationId}</p></td>
                <td className="whitespace-nowrap px-4 py-2.5"><p className="text-slate-900">{r.employeeName}</p><p className="text-xs text-slate-500">{r.employeeId}</p></td>
                <td className="px-4 py-2.5"><p className="text-slate-900">{r.formName}</p><p className="font-mono text-[11px] text-slate-500">{r.reference}</p></td>
                <td className="whitespace-nowrap px-4 py-2.5 text-slate-700">{sentence(r.stage)}{r.lastError && <AlertTriangle className="ml-1 inline size-3.5 text-red-500" />}</td>
                <td className="px-4 py-2.5"><StatusBadge status={r.status} /></td>
                <td className="px-4 py-2.5 tabular-nums text-slate-600">{r.metrics.toolCalls}{r.metrics.retries ? <span className="text-xs text-amber-600"> ({r.metrics.retries} retries)</span> : ""}</td>
                <td className="px-4 py-2.5 tabular-nums text-slate-600">{ms(r.metrics.totalExecutionMs)}</td>
                <td className="whitespace-nowrap px-4 py-2.5 text-slate-500">{fmtDateTime(r.updatedAt)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Drawer open={!!workflowId} onClose={() => navigate("monitor")} title={detail ? `${detail.state.formName} · ${detail.state.workflowId}` : "Workflow"} width="max-w-5xl">
        {!detail ? <Spinner /> : (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge status={detail.metrics.status} />
              <span className="text-slate-600">Stage: <b>{sentence(detail.state.stage)}</b></span>
              <span className="text-slate-400">·</span>
              <span className="text-slate-600">Employee {detail.state.employeeId}</span>
              <span className="text-slate-400">·</span>
              <span className="font-mono text-xs text-slate-500">{detail.state.conversationId}</span>
              {detail.state.reference && <span className="font-mono text-xs text-slate-700">{detail.state.reference}</span>}
            </div>
            <section>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Execution sequence</h3>
              <WorkflowTrace stages={detail.stages} />
              {detail.stages.filter((s) => s.error).map((s) => (
                <p key={s.id} className="mt-2 rounded-md bg-red-50 px-3 py-2 text-xs text-red-800"><b>{sentence(s.stage)}:</b> {s.error}</p>
              ))}
            </section>
            <section className="grid gap-3 sm:grid-cols-4">
              {[
                ["Agent time", ms(detail.metrics.totalExecutionMs)], ["Avg response", ms(detail.metrics.avgResponseMs)], ["Agent steps", detail.metrics.agentSteps], ["Tool calls", detail.metrics.toolCalls],
                ["Retries", detail.metrics.retries], ["Validation errors", detail.metrics.validationErrors], ["Clarification turns", detail.metrics.clarificationTurns], ["Recovery", sentence(detail.metrics.recoveryStatus)],
                ["Tokens in/out", `${detail.metrics.inputTokens}/${detail.metrics.outputTokens}`], ["Submission", sentence(detail.metrics.submissionStatus)], ["Completion", sentence(detail.metrics.completionStatus)], ["Blocked calls", detail.metrics.blockedToolCalls],
              ].map(([k, v]) => (
                <div key={String(k)} className="rounded-lg border border-slate-200 px-3 py-2"><p className="text-[11px] text-slate-500">{k}</p><p className="text-sm font-medium tabular-nums text-slate-900">{v}</p></div>
              ))}
            </section>
            <section>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Agent runs</h3>
              <Table head={["Run", "Started", "Status", "Steps", "Tools", "Duration", "Tokens", ""]}>
                {detail.runs.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2 font-mono text-[11px]">{r.id}</td>
                    <td className="px-4 py-2 text-xs text-slate-600">{fmtDateTime(r.started_at)}</td>
                    <td className="px-4 py-2"><StatusBadge status={r.status} /></td>
                    <td className="px-4 py-2 tabular-nums">{r.steps}</td>
                    <td className="px-4 py-2 tabular-nums">{r.tool_calls}</td>
                    <td className="px-4 py-2 tabular-nums">{ms(r.duration_ms)}</td>
                    <td className="px-4 py-2 text-xs tabular-nums">{r.input_tokens}/{r.output_tokens}</td>
                    <td className="px-4 py-2 text-right"><a className="text-xs font-medium text-brand-600 hover:underline" href={`#/logs/${r.id}`}>Trace</a></td>
                  </tr>
                ))}
              </Table>
            </section>
            <section>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Tool executions</h3>
              <Table head={["Time", "Tool", "Status", "Attempts", "Duration", "Error"]}>
                {detail.tools.map((t) => (
                  <tr key={t.id}>
                    <td className="px-4 py-2 text-xs text-slate-500">{fmtTime(t.started_at)}</td>
                    <td className="px-4 py-2 font-mono text-xs">{t.tool_name}</td>
                    <td className="px-4 py-2"><StatusBadge status={t.status} /></td>
                    <td className="px-4 py-2 tabular-nums">{t.attempts}</td>
                    <td className="px-4 py-2 tabular-nums">{ms(t.duration_ms)}</td>
                    <td className="max-w-xs truncate px-4 py-2 text-xs text-red-700" title={t.error ?? ""}>{t.error}</td>
                  </tr>
                ))}
              </Table>
            </section>
            <section>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Authoritative workflow state</h3>
              <pre className="scroll-thin max-h-80 overflow-auto rounded-lg bg-slate-900 p-3 text-[11px] leading-relaxed text-slate-100">{JSON.stringify(detail.state, null, 2)}</pre>
            </section>
          </div>
        )}
      </Drawer>
    </div>
  );
}
