import { useEffect, useState } from "react";
import { Filter, GitBranch, RefreshCw } from "lucide-react";
import { useApp } from "../App";
import { api } from "../lib/api";
import { Empty, LockedPanel, Modal, PageHeader, Spinner, StatusBadge } from "../lib/ui";

interface Log {
  id: number; ts: string; conversation_id: string | null; workflow_id: string | null; employee_id: string | null;
  node: string; node_label: string; event_type: string; tool_name: string; status: string; duration_ms: number; error: string; payload: any;
}

const EMPTY = { date_from: "", date_to: "", employee_id: "", workflow_id: "", status: "", tool: "", event_type: "" };

export default function Logs() {
  const { isAdmin } = useApp();
  const [f, setF] = useState(EMPTY);
  const [data, setData] = useState<{ total: number; items: Log[]; facets: any } | null>(null);
  const [row, setRow] = useState<Log | null>(null);
  const [trace, setTrace] = useState<{ id: string; items: Log[] } | null>(null);

  const load = (filters = f) => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]);
    q.set("limit", "300");
    api.get<any>(`/api/logs?${q}`).then(setData);
  };
  useEffect(() => { if (isAdmin) load(); }, [isAdmin]);
  if (!isAdmin) return <LockedPanel what="Agent execution logs" />;

  const openTrace = async (wid: string) => {
    const items = await api.get<Log[]>(`/api/logs/trace?workflow_id=${wid}`);
    setTrace({ id: wid, items });
  };

  const set = (k: keyof typeof EMPTY, v: string) => setF({ ...f, [k]: v });

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader title="Agent Execution Logs" subtitle="Observable events only: graph nodes, tool calls (inputs/outputs redacted), validation, approvals, errors. No hidden model reasoning is recorded."
        actions={<button className="btn-secondary" onClick={() => load()}><RefreshCw className="h-4 w-4" />Refresh</button>} />
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-4 lg:grid-cols-8">
        <div><label className="label">From</label><input type="date" className="input" value={f.date_from} onChange={(e) => set("date_from", e.target.value)} /></div>
        <div><label className="label">To</label><input type="date" className="input" value={f.date_to} onChange={(e) => set("date_to", e.target.value)} /></div>
        <div><label className="label">Employee</label><input className="input" placeholder="E1001" value={f.employee_id} onChange={(e) => set("employee_id", e.target.value)} /></div>
        <div><label className="label">Workflow</label><input className="input" placeholder="wf_…" value={f.workflow_id} onChange={(e) => set("workflow_id", e.target.value)} /></div>
        <div><label className="label">Status</label><select className="input" value={f.status} onChange={(e) => set("status", e.target.value)}><option value="">Any</option>{data?.facets.statuses.map((s: string) => <option key={s}>{s}</option>)}</select></div>
        <div><label className="label">Tool</label><select className="input" value={f.tool} onChange={(e) => set("tool", e.target.value)}><option value="">Any</option>{data?.facets.tools.map((s: string) => <option key={s}>{s}</option>)}</select></div>
        <div><label className="label">Event type</label><select className="input" value={f.event_type} onChange={(e) => set("event_type", e.target.value)}><option value="">Any</option>{data?.facets.event_types.map((s: string) => <option key={s}>{s}</option>)}</select></div>
        <div className="flex items-end gap-2"><button className="btn-primary flex-1" onClick={() => load()}><Filter className="h-4 w-4" />Apply</button><button className="btn-ghost" onClick={() => { setF(EMPTY); load(EMPTY); }}>Reset</button></div>
      </div>
      <div className="card overflow-x-auto">
        {!data ? <div className="flex justify-center p-10"><Spinner /></div> : data.items.length === 0 ? <Empty title="No log entries match" /> : (
          <>
            <p className="border-b border-slate-100 px-4 py-2 text-xs text-slate-500">Showing {data.items.length} of {data.total} events (newest first)</p>
            <table className="w-full">
              <thead><tr>
                <th className="th">Timestamp</th><th className="th">Conversation</th><th className="th">Workflow</th><th className="th">Employee</th>
                <th className="th">Graph node</th><th className="th">Event</th><th className="th">Tool</th><th className="th">Status</th><th className="th">Duration</th><th className="th">Error</th>
              </tr></thead>
              <tbody>
                {data.items.map((l) => (
                  <tr key={l.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setRow(l)}>
                    <td className="td whitespace-nowrap text-xs">{l.ts.replace("T", " ").slice(0, 19)}</td>
                    <td className="td font-mono text-[11px] text-slate-500">{l.conversation_id?.slice(0, 13) || "—"}</td>
                    <td className="td font-mono text-[11px]">{l.workflow_id ? <button className="text-brand-700 hover:underline" onClick={(e) => { e.stopPropagation(); openTrace(l.workflow_id!); }}>{l.workflow_id.slice(0, 11)}</button> : "—"}</td>
                    <td className="td text-xs">{l.employee_id || "—"}</td>
                    <td className="td text-xs">{l.node_label || "—"}</td>
                    <td className="td text-xs">{l.event_type}</td>
                    <td className="td font-mono text-[11px]">{l.tool_name || "—"}</td>
                    <td className="td"><StatusBadge status={l.status} /></td>
                    <td className="td text-xs">{l.duration_ms ? `${l.duration_ms} ms` : "—"}</td>
                    <td className="td max-w-[220px] truncate text-xs text-red-600" title={l.error}>{l.error}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
      <Modal open={!!row} onClose={() => setRow(null)} title={`Event #${row?.id} · ${row?.event_type}`} wide>
        {row && (
          <div className="space-y-3 text-sm">
            <div className="grid grid-cols-2 gap-2 text-xs md:grid-cols-4">
              <p><span className="text-slate-500">Node:</span> {row.node_label || "—"}</p>
              <p><span className="text-slate-500">Tool:</span> {row.tool_name || "—"}</p>
              <p><span className="text-slate-500">Status:</span> {row.status}</p>
              <p><span className="text-slate-500">Duration:</span> {row.duration_ms} ms</p>
            </div>
            {row.error && <p className="rounded bg-red-50 p-2 text-xs text-red-700">{row.error}</p>}
            <pre className="max-h-96 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">{JSON.stringify(row.payload, null, 2)}</pre>
            {row.workflow_id && <button className="btn-secondary" onClick={() => { openTrace(row.workflow_id!); setRow(null); }}><GitBranch className="h-4 w-4" />View workflow trace</button>}
          </div>
        )}
      </Modal>
      <Modal open={!!trace} onClose={() => setTrace(null)} title={`Execution trace · ${trace?.id}`} wide>
        <ol className="relative max-h-[65vh] space-y-1 overflow-y-auto border-l-2 border-slate-200 pl-4">
          {trace?.items.map((l) => (
            <li key={l.id} className="text-xs">
              <span className={`absolute -left-[5px] mt-1 h-2 w-2 rounded-full ${l.status === "error" ? "bg-red-500" : l.event_type.startsWith("tool") ? "bg-violet-500" : l.event_type === "node" ? "bg-brand-500" : "bg-slate-400"}`} />
              <span className="text-slate-400">{l.ts.slice(11, 23)}</span>{" "}
              <span className="font-medium">{l.event_type === "node" ? l.node_label : l.event_type}</span>
              {l.tool_name && <span className="font-mono text-violet-700"> {l.tool_name}</span>}
              {l.duration_ms > 0 && <span className="text-slate-400"> · {l.duration_ms} ms</span>}
              {l.error && <span className="text-red-600"> · {l.error}</span>}
            </li>
          ))}
        </ol>
      </Modal>
    </div>
  );
}
