import { useEffect, useState } from "react";
import { Check, Clock3, MessageSquareReply, X } from "lucide-react";
import { api, getEmployeeId } from "../lib/api";
import { fmtDate, fmtDateTime, sentence } from "../lib/format";
import { Button, cx, inputCls, Spinner, StatusBadge } from "./ui";

export interface Application {
  id: string;
  reference: string;
  employeeId: string;
  formId: string;
  formName: string;
  status: string;
  approvalStage: string | null;
  data: Record<string, any>;
  workflowId: string | null;
  leaveType: string | null;
  startDate: string | null;
  endDate: string | null;
  days: number | null;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Approval {
  id: string;
  step: number;
  approverName: string;
  approverRole: string;
  reason: string;
  status: string;
  comment: string | null;
  requestedAt: string | null;
  decidedAt: string | null;
}
interface Detail {
  application: Application;
  employee: { name: string; department: string } | null;
  approvals: Approval[];
  history: Array<{ event: string; actor_name: string | null; detail: string | null; at: string }>;
}

const label = (k: string) => sentence(k.replace(/_id$/, " ID"));

function display(v: any): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "object" && "filename" in v) return v.filename;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return fmtDate(v);
  if (typeof v === "string") return v.replace(/_/g, " ");
  return String(v);
}

export function ApprovalChain({ approvals }: { approvals: Approval[] }) {
  if (!approvals.length) return <p className="text-sm text-slate-500">No approval needed.</p>;
  return (
    <ol className="space-y-3">
      {approvals.map((a) => (
        <li key={a.id} className="flex gap-3">
          <span className={cx("mt-0.5 grid size-6 shrink-0 place-items-center rounded-full", a.status === "approved" ? "bg-emerald-100 text-emerald-700" : a.status === "rejected" ? "bg-red-100 text-red-700" : a.status === "pending" ? "bg-violet-100 text-violet-700" : "bg-slate-100 text-slate-400")}>
            {a.status === "approved" ? <Check className="size-3.5" /> : a.status === "rejected" ? <X className="size-3.5" /> : a.status === "info_requested" ? <MessageSquareReply className="size-3.5" /> : <Clock3 className="size-3.5" />}
          </span>
          <div className="min-w-0 flex-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-900">{a.approverName}</span>
              <span className="text-xs text-slate-500">{sentence(a.approverRole)}</span>
              <StatusBadge status={a.status} />
            </div>
            <p className="text-xs text-slate-500">{a.reason}</p>
            {a.comment && <p className="mt-1 rounded-md bg-slate-50 px-2 py-1 text-xs text-slate-700">“{a.comment}”</p>}
            <p className="mt-0.5 text-[11px] text-slate-400">{a.decidedAt ? `Decided ${fmtDateTime(a.decidedAt)}` : a.requestedAt ? `Requested ${fmtDateTime(a.requestedAt)}` : "Not reached yet"}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function ApplicationDetail({ id, onChanged, actions }: { id: string; onChanged?: () => void; actions?: (d: Detail) => React.ReactNode }) {
  const [d, setD] = useState<Detail | null>(null);
  const [info, setInfo] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const load = () => api<Detail>(`/applications/${id}`).then(setD).catch((e) => setErr(e.message));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (err) return <p className="text-sm text-red-700">{err}</p>;
  if (!d) return <Spinner />;
  const a = d.application;
  const infoOpen = d.approvals.some((x) => x.status === "info_requested");
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge status={a.status} />
        {a.approvalStage && <span className="text-sm text-slate-600">{a.approvalStage}</span>}
      </div>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
        <div><dt className="text-xs text-slate-500">Reference</dt><dd className="font-mono text-slate-900">{a.reference}</dd></div>
        <div><dt className="text-xs text-slate-500">Form</dt><dd className="text-slate-900">{a.formName}</dd></div>
        <div><dt className="text-xs text-slate-500">Applicant</dt><dd className="text-slate-900">{d.employee?.name} · {d.employee?.department}</dd></div>
        <div><dt className="text-xs text-slate-500">Submitted</dt><dd className="text-slate-900">{a.submittedAt ? fmtDateTime(a.submittedAt) : "Not yet"}</dd></div>
      </dl>
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Details</h3>
        <dl className="divide-y divide-slate-100 rounded-lg border border-slate-200">
          {Object.entries(a.data).map(([k, v]) => (
            <div key={k} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3 px-3 py-2 text-sm">
              <dt className="text-slate-500">{label(k)}</dt>
              <dd className="break-words text-slate-900">
                {v && typeof v === "object" && "id" in v ? <a className="text-brand-600 hover:underline" href={`/api/attachments/${v.id}`} target="_blank" rel="noreferrer" onClick={(e) => { e.preventDefault(); openAttachment(v.id); }}>{display(v)}</a> : display(v)}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Approval chain</h3>
        <ApprovalChain approvals={d.approvals} />
      </div>
      {infoOpen && a.status === "pending_approval" && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
          <p className="text-sm font-medium text-amber-900">Your approver asked for more information</p>
          <textarea className={cx(inputCls, "mt-2")} rows={3} value={info} onChange={(e) => setInfo(e.target.value)} placeholder="Type your reply…" />
          <Button className="mt-2" size="sm" variant="primary" disabled={info.trim().length < 3} onClick={async () => { await api(`/applications/${a.id}/respond`, { body: { information: info } }); setInfo(""); load(); onChanged?.(); }}>Send to approver</Button>
        </div>
      )}
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">History</h3>
        <ol className="space-y-2 border-l border-slate-200 pl-4">
          {d.history.map((h, i) => (
            <li key={i} className="relative text-sm">
              <span className="absolute -left-[21px] top-1.5 size-2 rounded-full bg-slate-300" />
              <p className="text-slate-800"><span className="font-medium">{sentence(h.event)}</span>{h.actor_name ? ` · ${h.actor_name}` : ""}</p>
              {h.detail && <p className="text-xs text-slate-500">{h.detail}</p>}
              <p className="text-[11px] text-slate-400">{fmtDateTime(h.at)}</p>
            </li>
          ))}
        </ol>
      </div>
      {actions?.(d)}
    </div>
  );
}

async function openAttachment(id: string) {
  const res = await fetch(`/api/attachments/${id}`, { headers: { "x-employee-id": getEmployeeId() ?? "" } });
  if (!res.ok) return;
  const url = URL.createObjectURL(await res.blob());
  window.open(url, "_blank");
}
