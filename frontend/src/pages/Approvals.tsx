import { useEffect, useState } from "react";
import { Check, CheckSquare, HelpCircle, X } from "lucide-react";
import { useApp } from "../App";
import { api } from "../lib/api";
import { Empty, fmtDate, PageHeader, Spinner, StatusBadge } from "../lib/ui";
import { AppDetail } from "./Applications";

interface Item {
  id: string;
  application_id: string;
  approver_id: string;
  approver_name: string;
  status: string;
  reasons: string[];
  comment: string;
  requested_at: string;
  decided_at: string | null;
  employee_name: string;
  application: any;
}

export default function Approvals() {
  const { isApprover, me } = useApp();
  const [data, setData] = useState<{ pending: Item[]; history: Item[] } | null>(null);
  const [comment, setComment] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<string | null>(null);

  const load = () => api.get<{ pending: Item[]; history: Item[] }>("/api/approvals").then(setData).catch((e) => setErr(e.message));
  useEffect(() => { if (isApprover) load(); }, [isApprover]);

  if (!isApprover) return <div className="card p-10 text-center text-sm text-slate-500">This page is for approvers. Switch to Daniel Lee, Sarah Tan or Priya Nair.</div>;

  const decide = async (it: Item, decision: string) => {
    const c = comment[it.application_id] || "";
    if (decision !== "approve" && !c.trim()) { setErr("Please add a comment explaining the decision or what information you need."); return; }
    setBusy(it.application_id);
    setErr(null);
    try {
      await api.post(`/api/approvals/${it.application_id}/decision`, { decision, comment: c });
      await load();
    } catch (e: any) { setErr(e.message); } finally { setBusy(null); }
  };

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Approvals" subtitle={`Simulated approver inbox for ${me?.name}. Decisions resume the paused approval workflow.`} />
      {err && <p className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}
      {!data ? <div className="flex justify-center p-10"><Spinner /></div> : (
        <>
          <div className="space-y-3">
            {data.pending.length === 0 && <div className="card"><Empty icon={<CheckSquare className="h-10 w-10" />} title="Nothing waiting for you" /></div>}
            {data.pending.map((it) => {
              const a = it.application;
              return (
                <div key={it.id} className="card p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-semibold text-slate-900">{a.form_name} <span className="font-mono text-sm font-normal text-slate-500">{a.reference}</span></p>
                      <p className="text-sm text-slate-500">{it.employee_name} · requested {fmtDate(it.requested_at, true)}{it.approver_name ? ` · approver ${it.approver_name}` : ""}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      {it.status === "info_requested" && <StatusBadge status="Awaiting Confirmation" />}
                      <button className="btn-ghost text-xs" onClick={() => setView(it.application_id)}>Full details</button>
                    </div>
                  </div>
                  <div className="mt-3 grid gap-3 text-sm md:grid-cols-2">
                    <div className="rounded-lg bg-slate-50 p-3">
                      {a.form_name === "Leave Application" ? (
                        <p>{a.data.leave_type} leave · {a.start_date} → {a.end_date} · <strong>{a.leave_days} {a.leave_days === 1 ? "day" : "days"}</strong><br /><span className="text-slate-500">{a.data.reason}</span></p>
                      ) : (
                        <ul className="space-y-0.5">{Object.entries(a.data).filter(([k, v]) => v && typeof v !== "object" && !["employee_id", "employee_name"].includes(k)).slice(0, 6).map(([k, v]) => <li key={k}><span className="text-slate-500">{k.replace(/_/g, " ")}:</span> {String(v)}</li>)}</ul>
                      )}
                    </div>
                    <div className="rounded-lg bg-violet-50 p-3 text-violet-800">
                      <p className="text-xs font-semibold uppercase tracking-wide">Approval reason</p>
                      <ul className="mt-1 list-disc pl-4 text-sm">{it.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
                      {it.status === "info_requested" && <p className="mt-2 text-xs">Waiting for the employee to answer: "{it.comment}"</p>}
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <input className="input flex-1" placeholder="Comment (required to reject or request information)"
                      value={comment[it.application_id] || ""} onChange={(e) => setComment({ ...comment, [it.application_id]: e.target.value })} />
                    <button className="btn-primary bg-emerald-600 hover:bg-emerald-700" disabled={busy === it.application_id} onClick={() => decide(it, "approve")}><Check className="h-4 w-4" />Approve</button>
                    <button className="btn-danger" disabled={busy === it.application_id} onClick={() => decide(it, "reject")}><X className="h-4 w-4" />Reject</button>
                    <button className="btn-secondary" disabled={busy === it.application_id} onClick={() => decide(it, "request_info")}><HelpCircle className="h-4 w-4" />Request info</button>
                  </div>
                </div>
              );
            })}
          </div>
          <h2 className="mb-2 mt-8 text-sm font-semibold text-slate-900">Recent decisions</h2>
          <div className="card overflow-x-auto">
            {data.history.length === 0 ? <Empty title="No decisions yet" /> : (
              <table className="w-full"><thead><tr><th className="th">Reference</th><th className="th">Employee</th><th className="th">Decision</th><th className="th">Comment</th><th className="th">Decided</th></tr></thead>
                <tbody>{data.history.map((it) => (
                  <tr key={it.id}><td className="td font-mono text-xs">{it.application.reference}</td><td className="td">{it.employee_name}</td>
                    <td className="td"><StatusBadge status={it.status === "approved" ? "Approved" : "Rejected"} /></td>
                    <td className="td text-slate-500">{it.comment || "—"}</td><td className="td text-slate-500">{fmtDate(it.decided_at, true)}</td></tr>
                ))}</tbody></table>
            )}
          </div>
        </>
      )}
      {view && <AppDetail id={view} onClose={() => setView(null)} onChanged={load} approverView />}
    </div>
  );
}
