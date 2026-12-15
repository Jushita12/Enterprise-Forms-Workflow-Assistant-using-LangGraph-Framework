import { Fragment, useEffect, useState } from "react";
import { ArrowRight, Ban, Download, RefreshCw, RotateCcw } from "lucide-react";
import { useApp } from "../App";
import { api } from "../lib/api";
import { cx, Empty, fmtDate, LockedPanel, PageHeader, Spinner, StatCard, StatusBadge } from "../lib/ui";

const TABS = ["all", "active", "paused", "pending_approval", "completed", "failed", "cancelled"];

export default function Monitor() {
  const { isAdmin } = useApp();
  const [data, setData] = useState<{ items: any[]; counts: Record<string, number> } | null>(null);
  const [metrics, setMetrics] = useState<any>(null);
  const [tab, setTab] = useState("all");
  const [sel, setSel] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => {
    api.get<any>(`/api/workflows${tab !== "all" ? `?status=${tab}` : ""}`).then(setData);
    api.get<any>("/api/metrics/summary").then(setMetrics);
  };
  useEffect(() => { if (isAdmin) load(); }, [tab, isAdmin]);
  useEffect(() => { if (sel) api.get<any>(`/api/workflows/${sel}`).then(setDetail); else setDetail(null); }, [sel]);

  if (!isAdmin) return <LockedPanel what="The Workflow Monitor" />;

  const retry = async () => {
    setMsg(null);
    try { const r = await api.post<any>(`/api/workflows/${sel}/retry`); setMsg(r.ok ? "Workflow resumed." : `Retry failed: ${r.error}`); }
    catch (e: any) { setMsg(e.message); }
    load(); api.get<any>(`/api/workflows/${sel}`).then(setDetail);
  };
  const cancel = async () => {
    if (!confirm("Cancel this workflow? Draft applications linked to it are cancelled; submitted ones are not changed.")) return;
    try { await api.post(`/api/workflows/${sel}/cancel`); } catch (e: any) { setMsg(e.message); }
    load(); api.get<any>(`/api/workflows/${sel}`).then(setDetail);
  };

  const maxForm = metrics ? Math.max(1, ...Object.values<any>(metrics.by_form).map((f) => f.total)) : 1;

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader title="Workflow Monitor" subtitle="Live view of every LangGraph workflow: form conversations and approval workflows."
        actions={<>
          <a className="btn-secondary" href="#" onClick={(e) => { e.preventDefault(); download("/api/metrics/export?format=csv", "workflow_metrics.csv"); }}><Download className="h-4 w-4" />Export CSV</a>
          <a className="btn-secondary" href="#" onClick={(e) => { e.preventDefault(); download("/api/metrics/export?format=json", "workflow_metrics.json"); }}><Download className="h-4 w-4" />JSON</a>
          <button className="btn-secondary" onClick={load}><RefreshCw className="h-4 w-4" />Refresh</button>
        </>} />

      {metrics && (
        <div className="mb-6 grid gap-4 lg:grid-cols-4">
          <div className="grid grid-cols-2 gap-4 lg:col-span-2">
            <StatCard label="Successful workflows" value={`${metrics.success_pct}%`} tone="green" />
            <StatCard label="Failed workflows" value={`${metrics.failure_pct}%`} tone="red" />
            <StatCard label="Avg completion time" value={`${(metrics.avg_completion_ms / 1000).toFixed(1)} s`} tone="blue" />
            <StatCard label="Avg tool calls / workflow" value={metrics.avg_tool_calls} tone="violet" />
            <StatCard label="Avg clarification turns" value={metrics.avg_clarification_turns} tone="amber" />
            <StatCard label="Avg response time" value={`${Math.round(metrics.avg_response_ms)} ms`} tone="slate" />
          </div>
          <div className="card p-4">
            <p className="mb-3 text-sm font-semibold">Completion by form</p>
            {Object.entries<any>(metrics.by_form).map(([k, v]) => (
              <div key={k} className="mb-2">
                <div className="flex justify-between text-xs"><span className="text-slate-600">{k.replace(/_/g, " ")}</span><span>{v.completed}/{v.total}</span></div>
                <div className="mt-1 flex h-2 overflow-hidden rounded-full bg-slate-100">
                  <div className="bg-emerald-500" style={{ width: `${(v.completed / maxForm) * 100}%` }} />
                  <div className="bg-red-400" style={{ width: `${(v.failed / maxForm) * 100}%` }} />
                </div>
              </div>
            ))}
            {Object.keys(metrics.by_form).length === 0 && <p className="text-xs text-slate-400">No form workflows yet.</p>}
            <p className="mt-3 text-xs text-slate-500">Retries: {metrics.total_retries} · Tokens: {metrics.total_tokens}</p>
          </div>
          <div className="card p-4">
            <p className="mb-3 text-sm font-semibold">Failure breakdown</p>
            {Object.keys(metrics.failure_breakdown).length === 0 ? <p className="text-xs text-slate-400">No errors recorded.</p> : (
              <ul className="space-y-1 text-xs">{Object.entries<number>(metrics.failure_breakdown).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => (
                <li key={k} className="flex justify-between gap-2"><span className="truncate font-mono text-slate-600">{k}</span><span className="font-semibold">{n}</span></li>))}</ul>
            )}
          </div>
        </div>
      )}

      <div className="mb-3 flex flex-wrap gap-1.5">
        {TABS.map((t) => (
          <button key={t} onClick={() => setTab(t)} className={cx("rounded-full border px-3 py-1 text-xs font-medium capitalize",
            tab === t ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50")}>
            {t.replace(/_/g, " ")} {t !== "all" && data?.counts[t] ? <span className="text-slate-400">({data.counts[t]})</span> : null}
          </button>
        ))}
      </div>

      <div className="grid gap-6 xl:grid-cols-5">
        <div className="card overflow-x-auto xl:col-span-3">
          {!data ? <div className="flex justify-center p-10"><Spinner /></div> : data.items.length === 0 ? <Empty title="No workflows" /> : (
            <table className="w-full">
              <thead><tr><th className="th">Workflow</th><th className="th">Employee</th><th className="th">Status</th><th className="th">Current node</th><th className="th">Duration</th></tr></thead>
              <tbody>
                {data.items.map((w) => (
                  <tr key={w.id} onClick={() => setSel(w.id)} className={cx("cursor-pointer", sel === w.id ? "bg-brand-50" : "hover:bg-slate-50")}>
                    <td className="td"><p className="font-mono text-xs">{w.id}</p><p className="text-xs text-slate-500">{w.kind} · {w.form_id || "—"}</p>
                      <p className="font-mono text-[10px] text-slate-400">{w.conversation_id || ""}</p></td>
                    <td className="td text-sm">{w.employee_id}</td>
                    <td className="td"><StatusBadge status={w.status} /></td>
                    <td className="td text-xs">{w.current_node_label}</td>
                    <td className="td text-xs">{w.duration_ms != null ? `${(w.duration_ms / 1000).toFixed(1)} s` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="xl:col-span-2">
          {!detail ? <div className="card p-8 text-center text-sm text-slate-500">Select a workflow to see its execution history.</div> : (
            <div className="card p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-mono text-sm font-semibold">{detail.id}</p>
                  <p className="text-xs text-slate-500">{detail.kind} · {detail.form_id} · started {fmtDate(detail.started_at, true)}</p>
                  <p className="text-xs text-slate-500">Employee {detail.employee_id} · application {detail.application_id || "—"}</p>
                </div>
                <StatusBadge status={detail.status} />
              </div>
              {detail.error && <p className="mt-2 rounded bg-red-50 p-2 text-xs text-red-700">{detail.error}</p>}
              {msg && <p className="mt-2 rounded bg-slate-100 p-2 text-xs">{msg}</p>}
              <div className="mt-2 flex gap-2">
                {detail.status === "failed" && <button className="btn-secondary text-xs" onClick={retry}><RotateCcw className="h-3.5 w-3.5" />Retry / resume</button>}
                {!["completed", "cancelled"].includes(detail.status) && <button className="btn-danger text-xs" onClick={cancel}><Ban className="h-3.5 w-3.5" />Cancel</button>}
              </div>
              <p className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">Execution sequence</p>
              <div className="flex flex-wrap items-center gap-1">
                {detail.sequence.map((s: any, i: number) => (
                  <Fragment key={i}>
                    {i > 0 && <ArrowRight className="h-3 w-3 text-slate-300" />}
                    <span title={s.error || `${s.duration_ms} ms`} className={cx("rounded-md px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset",
                      s.status === "error" ? "bg-red-50 text-red-700 ring-red-200" : s.status === "paused" ? "bg-amber-50 text-amber-700 ring-amber-200" : "bg-slate-50 text-slate-700 ring-slate-200")}>
                      {s.label}{s.status === "paused" ? " ⏸" : ""}
                    </span>
                  </Fragment>
                ))}
                {["completed"].includes(detail.status) && <><ArrowRight className="h-3 w-3 text-slate-300" /><span className="rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">Completed</span></>}
              </div>
              {detail.sequence.some((s: any) => s.status === "error") && (
                <div className="mt-3 space-y-1">{detail.sequence.filter((s: any) => s.status === "error").map((s: any, i: number) => (
                  <p key={i} className="rounded bg-red-50 p-2 text-xs text-red-700"><strong>{s.label}:</strong> {s.error}</p>))}</div>
              )}
              <p className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">Metrics</p>
              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                {["turns", "node_executions", "tool_calls", "retries", "validation_errors", "clarification_turns"].map((k) => (
                  <div key={k} className="rounded-lg bg-slate-50 p-2"><p className="text-lg font-semibold">{detail.metrics[k] ?? 0}</p><p className="text-slate-500">{k.replace(/_/g, " ")}</p></div>
                ))}
              </div>
              <p className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">Tool calls & events</p>
              <ul className="max-h-72 space-y-1 overflow-y-auto text-xs">
                {detail.events.filter((e: any) => !["node"].includes(e.event_type)).map((e: any) => (
                  <li key={e.id} className="flex items-center justify-between gap-2 rounded bg-slate-50 px-2 py-1">
                    <span className="truncate"><span className="text-slate-400">{e.ts.slice(11, 19)}</span> {e.event_type} {e.tool_name && <span className="font-mono">{e.tool_name}</span>}</span>
                    <StatusBadge status={e.status} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

async function download(path: string, name: string) {
  const res = await fetch(path, { headers: { "X-Employee-Id": localStorage.getItem("efa.employee") || "" } });
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
