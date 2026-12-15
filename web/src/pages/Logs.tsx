import { useCallback, useEffect, useState } from "react";
import { Filter, RotateCcw } from "lucide-react";
import { api } from "../lib/api";
import { navigate, useSession } from "../lib/session";
import { fmtDateTime, fmtTime, ms, sentence } from "../lib/format";
import { Button, Card, cx, Drawer, Empty, inputCls, Label, Spinner, StatusBadge, Table } from "../components/ui";

interface LogRow {
  id: number; ts: string; run_id: string | null; conversation_id: string | null; workflow_id: string | null; employee_id: string | null; stage: string | null;
  event_type: string; tool_name: string | null; status: string; duration_ms: number | null; error: string | null; data: any;
}
interface LogResp { total: number; rows: LogRow[]; facets: { eventTypes: string[]; tools: string[]; statuses: string[] } }
interface Trace { run: any; events: LogRow[]; tools: any[] }

const EMPTY = { from: "", to: "", employeeId: "", workflowId: "", status: "", tool: "", eventType: "" };

export function Logs({ runId }: { runId?: string }) {
  const { employees, toast } = useSession();
  const [filters, setFilters] = useState(EMPTY);
  const [data, setData] = useState<LogResp | null>(null);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<LogRow | null>(null);
  const [trace, setTrace] = useState<Trace | null>(null);
  const PAGE = 50;

  const load = useCallback(async (f = filters, p = page) => {
    const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]);
    qs.set("limit", String(PAGE));
    qs.set("offset", String(p * PAGE));
    setData(await api<LogResp>(`/admin/logs?${qs}`));
  }, [filters, page]);

  useEffect(() => {
    load().catch((e) => toast(e.message, "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  useEffect(() => {
    if (runId) api<Trace>(`/admin/runs/${runId}`).then(setTrace).catch((e) => toast(e.message, "error"));
    else setTrace(null);
  }, [runId, toast]);

  const set = (k: keyof typeof EMPTY, v: string) => setFilters((f) => ({ ...f, [k]: v }));
  const apply = () => {
    setPage(0);
    load(filters, 0).catch((e) => toast(e.message, "error"));
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Agent execution logs</h1>
        <p className="mt-1 text-sm text-slate-500">Observable events only: messages, model turns, tool calls with redacted inputs and outputs, validation, approvals and errors. Hidden model reasoning is never recorded.</p>
      </div>
      <Card>
        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-7">
          <div><Label htmlFor="f-from">From</Label><input id="f-from" type="date" className={inputCls} value={filters.from} onChange={(e) => set("from", e.target.value)} /></div>
          <div><Label htmlFor="f-to">To</Label><input id="f-to" type="date" className={inputCls} value={filters.to} onChange={(e) => set("to", e.target.value)} /></div>
          <div><Label htmlFor="f-emp">Employee</Label>
            <select id="f-emp" className={inputCls} value={filters.employeeId} onChange={(e) => set("employeeId", e.target.value)}>
              <option value="">All</option>{employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select></div>
          <div><Label htmlFor="f-wf">Workflow ID</Label><input id="f-wf" className={inputCls} value={filters.workflowId} onChange={(e) => set("workflowId", e.target.value)} placeholder="wf_…" /></div>
          <div><Label htmlFor="f-st">Status</Label>
            <select id="f-st" className={inputCls} value={filters.status} onChange={(e) => set("status", e.target.value)}>
              <option value="">All</option>{data?.facets.statuses.map((s) => <option key={s} value={s}>{sentence(s)}</option>)}
            </select></div>
          <div><Label htmlFor="f-tool">Tool</Label>
            <select id="f-tool" className={inputCls} value={filters.tool} onChange={(e) => set("tool", e.target.value)}>
              <option value="">All</option>{data?.facets.tools.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
          <div><Label htmlFor="f-ev">Event type</Label>
            <select id="f-ev" className={inputCls} value={filters.eventType} onChange={(e) => set("eventType", e.target.value)}>
              <option value="">All</option>{data?.facets.eventTypes.map((s) => <option key={s} value={s}>{s}</option>)}
            </select></div>
        </div>
        <div className="mt-3 flex gap-2">
          <Button size="sm" variant="primary" onClick={apply} icon={<Filter className="size-3.5" />}>Apply filters</Button>
          <Button size="sm" variant="ghost" onClick={() => { setFilters(EMPTY); setPage(0); load(EMPTY, 0); }} icon={<RotateCcw className="size-3.5" />}>Reset</Button>
        </div>
      </Card>

      <Card padded={false}>
        {!data ? <div className="p-8"><Spinner /></div> : (
          <>
            <Table head={["Timestamp", "Conversation", "Workflow", "Employee", "Stage", "Event", "Tool", "Status", "Duration", "Error"]} empty={data.rows.length === 0 ? <Empty title="No log entries match" /> : null}>
              {data.rows.map((r) => (
                <tr key={r.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setSelected(r)}>
                  <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{fmtDateTime(r.ts)}<span className="text-slate-400">:{new Date(r.ts).getSeconds().toString().padStart(2, "0")}</span></td>
                  <td className="px-4 py-2 font-mono text-[10px] text-slate-500">{r.conversation_id?.slice(-8) ?? "—"}</td>
                  <td className="px-4 py-2 font-mono text-[10px] text-slate-500">{r.workflow_id ? <a onClick={(e) => e.stopPropagation()} className="text-brand-600 hover:underline" href={`#/monitor/${r.workflow_id}`}>{r.workflow_id.slice(-8)}</a> : "—"}</td>
                  <td className="px-4 py-2 text-xs">{r.employee_id ?? "—"}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{r.stage ? sentence(r.stage) : "—"}</td>
                  <td className="whitespace-nowrap px-4 py-2 font-mono text-xs">{r.event_type}</td>
                  <td className="px-4 py-2 font-mono text-xs text-slate-600">{r.tool_name ?? ""}</td>
                  <td className="px-4 py-2"><StatusBadge status={r.status} /></td>
                  <td className="px-4 py-2 text-xs tabular-nums text-slate-600">{r.duration_ms !== null ? ms(r.duration_ms) : ""}</td>
                  <td className="max-w-[14rem] truncate px-4 py-2 text-xs text-red-700" title={r.error ?? ""}>{r.error}</td>
                </tr>
              ))}
            </Table>
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-2.5 text-sm text-slate-500">
              <span>{data.total} events</span>
              <div className="flex gap-2">
                <Button size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>Previous</Button>
                <Button size="sm" disabled={(page + 1) * PAGE >= data.total} onClick={() => setPage((p) => p + 1)}>Next</Button>
              </div>
            </div>
          </>
        )}
      </Card>

      <Drawer open={!!selected} onClose={() => setSelected(null)} title={selected ? `${selected.event_type}${selected.tool_name ? ` · ${selected.tool_name}` : ""}` : ""}>
        {selected && (
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-2 gap-3">
              {[["Time", fmtDateTime(selected.ts)], ["Status", selected.status], ["Run", selected.run_id], ["Workflow", selected.workflow_id], ["Conversation", selected.conversation_id], ["Employee", selected.employee_id], ["Stage", selected.stage], ["Duration", selected.duration_ms !== null ? ms(selected.duration_ms) : null]].map(([k, v]) => (
                <div key={k as string}><dt className="text-xs text-slate-500">{k}</dt><dd className="break-all font-mono text-xs">{v ?? "—"}</dd></div>
              ))}
            </dl>
            {selected.error && <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-800">{selected.error}</p>}
            {selected.run_id && <Button size="sm" onClick={() => { setSelected(null); navigate(`logs/${selected.run_id}`); }}>Open run trace</Button>}
            <pre className="scroll-thin max-h-[60vh] overflow-auto rounded-lg bg-slate-900 p-3 text-[11px] leading-relaxed text-slate-100">{JSON.stringify(selected.data, null, 2) ?? "null"}</pre>
          </div>
        )}
      </Drawer>

      <Drawer open={!!runId} onClose={() => navigate("logs")} title={`Execution trace · ${runId ?? ""}`} width="max-w-3xl">
        {!trace ? <Spinner /> : (
          <div className="space-y-4">
            {trace.run && (
              <div className="flex flex-wrap gap-2 text-xs text-slate-600">
                <StatusBadge status={trace.run.status} />
                <span>{trace.run.model}</span>·<span>{trace.run.steps} steps</span>·<span>{trace.run.tool_calls} tool calls</span>·<span>{ms(trace.run.duration_ms)}</span>·<span>{trace.run.input_tokens}/{trace.run.output_tokens} tokens</span>
              </div>
            )}
            <ol className="relative space-y-3 border-l border-slate-200 pl-5">
              {trace.events.map((e) => (
                <li key={e.id} className="relative">
                  <span className={cx("absolute -left-[26px] top-1 size-2.5 rounded-full ring-4 ring-white", e.status === "error" ? "bg-red-500" : e.status === "blocked" ? "bg-orange-500" : e.event_type.startsWith("tool") ? "bg-brand-500" : e.event_type === "llm_response" ? "bg-violet-500" : "bg-slate-400")} />
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-mono text-xs text-slate-400">{fmtTime(e.ts)}</span>
                    <span className="font-medium text-slate-900">{e.event_type}</span>
                    {e.tool_name && <span className="font-mono text-xs text-brand-700">{e.tool_name}</span>}
                    <StatusBadge status={e.status} />
                    {e.duration_ms !== null && <span className="text-xs text-slate-500">{ms(e.duration_ms)}</span>}
                  </div>
                  {e.error && <p className="text-xs text-red-700">{e.error}</p>}
                  {e.data && <details className="mt-1"><summary className="cursor-pointer text-xs text-slate-500">data</summary><pre className="mt-1 max-h-60 overflow-auto rounded bg-slate-50 p-2 text-[11px]">{JSON.stringify(e.data, null, 2)}</pre></details>}
                </li>
              ))}
            </ol>
          </div>
        )}
      </Drawer>
    </div>
  );
}
