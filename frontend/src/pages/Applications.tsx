import { useEffect, useMemo, useState } from "react";
import { FolderOpen, Play, RefreshCw, Send, XCircle } from "lucide-react";
import { useApp } from "../App";
import { api, Application } from "../lib/api";
import { cx, Empty, fmtDate, Modal, PageHeader, Spinner, StatusBadge } from "../lib/ui";

const STATUSES = ["All", "Draft", "Awaiting Confirmation", "Submitted", "Pending Approval", "Approved", "Rejected", "Failed", "Cancelled"];

export default function Applications() {
  const { navigate } = useApp();
  const [apps, setApps] = useState<Application[] | null>(null);
  const [filter, setFilter] = useState("All");
  const [selected, setSelected] = useState<string | null>(null);

  const load = () => api.get<Application[]>("/api/applications").then(setApps);
  useEffect(() => { load(); }, []);

  const shown = useMemo(() => (apps || []).filter((a) => filter === "All" || a.status === filter), [apps, filter]);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="My Applications" subtitle="Everything you have drafted or submitted. Only you can see your applications."
        actions={<button className="btn-secondary" onClick={load}><RefreshCw className="h-4 w-4" />Refresh</button>} />
      <div className="mb-3 flex flex-wrap gap-1.5">
        {STATUSES.map((s) => {
          const n = s === "All" ? apps?.length : apps?.filter((a) => a.status === s).length;
          return (
            <button key={s} onClick={() => setFilter(s)}
              className={cx("rounded-full border px-3 py-1 text-xs font-medium", filter === s ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50")}>
              {s} {n ? <span className="text-slate-400">({n})</span> : null}
            </button>
          );
        })}
      </div>
      <div className="card overflow-x-auto">
        {!apps ? <div className="flex justify-center p-10"><Spinner /></div> : shown.length === 0 ? (
          <Empty icon={<FolderOpen className="h-10 w-10" />} title="No applications here" hint="Use the AI Assistant to start one." />
        ) : (
          <table className="w-full">
            <thead><tr>
              <th className="th">Reference</th><th className="th">Form type</th><th className="th">Submitted</th><th className="th">Status</th>
              <th className="th">Approval stage</th><th className="th">Last updated</th><th className="th"></th>
            </tr></thead>
            <tbody>
              {shown.map((a) => (
                <tr key={a.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setSelected(a.id)}>
                  <td className="td font-mono text-xs">{a.reference || <span className="font-sans italic text-slate-400">not submitted</span>}</td>
                  <td className="td">{a.form_name}</td>
                  <td className="td">{fmtDate(a.submitted_at)}</td>
                  <td className="td"><StatusBadge status={a.status} /></td>
                  <td className="td text-slate-500">{a.approval_stage || "—"}</td>
                  <td className="td text-slate-500">{fmtDate(a.updated_at, true)}</td>
                  <td className="td text-right"><span className="text-xs font-medium text-brand-700">View</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {selected && <AppDetail id={selected} onClose={() => setSelected(null)} onChanged={load}
        onResume={(conv) => navigate(`assistant?c=${conv}`)} />}
    </div>
  );
}

export function AppDetail({ id, onClose, onChanged, onResume, approverView }: { id: string; onClose: () => void; onChanged: () => void; onResume?: (conv: string) => void; approverView?: boolean }) {
  const [a, setA] = useState<Application | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api.get<Application>(`/api/applications/${id}`).then(setA).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, [id]);

  const act = async (fn: () => Promise<any>) => {
    setBusy(true);
    setErr(null);
    try { await fn(); await load(); onChanged(); } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  const latestApproval = a?.approvals?.[a.approvals.length - 1];
  const infoRequested = latestApproval?.status === "info_requested";
  const canContinue = a && ["Draft", "Awaiting Confirmation", "Failed"].includes(a.status) && !approverView;

  return (
    <Modal open onClose={onClose} title={a ? `${a.form_name}${a.reference ? " · " + a.reference : ""}` : "Application"} wide>
      {!a ? (err ? <p className="text-sm text-red-600">{err}</p> : <div className="flex justify-center p-8"><Spinner /></div>) : (
        <div className="grid gap-6 md:grid-cols-5">
          <div className="md:col-span-3">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <StatusBadge status={a.status} />
              {a.approval_stage && <span className="text-sm text-slate-500">{a.approval_stage}</span>}
            </div>
            <dl className="grid grid-cols-[minmax(0,40%)_1fr] gap-x-4 gap-y-2 text-sm">
              {approverView && <><dt className="text-slate-500">Employee</dt><dd className="font-medium">{a.employee_name} ({a.employee_id})</dd></>}
              {(a.rows || []).map((r) => (
                <div key={r.id} className="contents"><dt className="text-slate-500">{r.label}</dt><dd className="font-medium text-slate-800">{r.display || "—"}</dd></div>
              ))}
              <dt className="text-slate-500">Destination</dt><dd>{a.destination || "—"}</dd>
              <dt className="text-slate-500">Submitted</dt><dd>{fmtDate(a.submitted_at, true)}</dd>
            </dl>
            {a.approval_required && (
              <div className="mt-4 rounded-lg border border-violet-200 bg-violet-50 p-3 text-sm text-violet-800">
                <p className="font-semibold">Approval{a.approver_name ? ` by ${a.approver_name}` : ""}</p>
                <ul className="mt-1 list-disc pl-5 text-xs">{a.approval_reasons.map((r) => <li key={r}>{r}</li>)}</ul>
              </div>
            )}
            {a.rejection_reason && <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700"><strong>Rejection reason:</strong> {a.rejection_reason}</p>}
            {infoRequested && !approverView && (
              <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-sm font-semibold text-amber-900">{latestApproval?.approver_name} asked for more information</p>
                <p className="mt-0.5 text-sm text-amber-800">"{latestApproval?.comment}"</p>
                <textarea className="input mt-2" rows={2} value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Your reply…" />
                <button className="btn-primary mt-2" disabled={!reply.trim() || busy} onClick={() => act(() => api.post(`/api/applications/${a.id}/respond`, { text: reply }).then(() => setReply("")))}>
                  <Send className="h-4 w-4" />Send reply
                </button>
              </div>
            )}
            {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
            {canContinue && (
              <div className="mt-5 flex gap-2">
                <button className="btn-primary" disabled={busy} onClick={() => act(async () => { const r = await api.post<{ conversation_id: string }>(`/api/applications/${a.id}/resume`); onResume?.(r.conversation_id); })}>
                  <Play className="h-4 w-4" />Continue in assistant
                </button>
                <button className="btn-danger" disabled={busy} onClick={() => confirm("Cancel this application?") && act(() => api.post(`/api/applications/${a.id}/cancel`))}>
                  <XCircle className="h-4 w-4" />Cancel application
                </button>
              </div>
            )}
          </div>
          <div className="md:col-span-2">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">History</p>
            <ol className="relative space-y-3 border-l border-slate-200 pl-4">
              {(a.events || []).map((e, i) => (
                <li key={i} className="text-sm">
                  <span className="absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full bg-brand-500" />
                  <p className="font-medium capitalize text-slate-800">{e.event.replace(/_/g, " ")}</p>
                  <p className="text-xs text-slate-500">{fmtDate(e.created_at, true)} · {e.actor_name || e.actor_id}</p>
                  {e.detail && <p className="text-xs text-slate-600">{e.detail}</p>}
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}
    </Modal>
  );
}
