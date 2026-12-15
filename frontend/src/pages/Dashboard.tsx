import { useEffect, useState } from "react";
import { ArrowRight, Briefcase, CalendarDays, CheckCircle2, Clock, FileEdit, FileText, KeyRound, Layers, Receipt, XCircle } from "lucide-react";
import { useApp } from "../App";
import { api, Application } from "../lib/api";
import { Empty, fmtDate, PageHeader, Spinner, StatCard, StatusBadge } from "../lib/ui";

interface Dash {
  stats: { total: number; drafts: number; pending: number; pending_approval: number; approved: number; rejected: number; submitted: number };
  recent_activity: { application_id: string; reference: string | null; form_name: string; status: string; updated_at: string; stage: string }[];
  frequent_forms: { id: string; name: string; category: string; description: string; uses: number }[];
  latest_draft: Application | null;
  approvals_waiting: number;
}

const FORM_ICON: Record<string, any> = { leave_application: CalendarDays, it_access_request: KeyRound, general_business_request: Briefcase, expense_claim: Receipt };

export default function Dashboard() {
  const { me, navigate, isApprover } = useApp();
  const [d, setD] = useState<Dash | null>(null);

  useEffect(() => {
    api.get<Dash>("/api/dashboard").then(setD).catch(() => {});
  }, []);

  const startPrompt = (prompt: string) => navigate(`assistant?new=1&prompt=${encodeURIComponent(prompt)}`);

  if (!me || !d) return <div className="flex justify-center p-20"><Spinner className="h-6 w-6" /></div>;
  const bal = me.leave_balance?.balances;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title={`Good day, ${me.name.split(" ")[0]}`} subtitle="Here's an overview of your applications and requests." />

      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        <div className="card p-5 lg:col-span-1">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-brand-100 font-semibold text-brand-700">
              {me.name.split(" ").map((p) => p[0]).slice(0, 2).join("")}
            </div>
            <div>
              <p className="font-semibold text-slate-900">{me.name}</p>
              <p className="text-sm text-slate-500">{me.job_title}</p>
            </div>
          </div>
          <dl className="mt-4 grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-slate-500">Employee ID</dt><dd className="font-medium">{me.id}</dd>
            <dt className="text-slate-500">Department</dt><dd className="font-medium">{me.department}</dd>
            <dt className="text-slate-500">Manager</dt><dd className="font-medium">{me.manager_name || "—"}</dd>
            <dt className="text-slate-500">Email</dt><dd className="truncate font-medium" title={me.email}>{me.email}</dd>
          </dl>
          {me.requires_additional_approval && (
            <p className="mt-3 rounded-lg bg-violet-50 px-3 py-2 text-xs text-violet-700">Your profile requires additional approval for all requests.</p>
          )}
          {bal && (
            <div className="mt-4 border-t border-slate-100 pt-3">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Leave balance</p>
              <div className="space-y-2">
                {Object.entries(bal).filter(([, b]) => b.entitlement > 0).map(([k, b]) => (
                  <div key={k}>
                    <div className="flex justify-between text-xs"><span className="text-slate-600">{b.label}</span><span className="font-medium">{b.available} / {b.entitlement} days</span></div>
                    <div className="mt-1 h-1.5 rounded-full bg-slate-100"><div className="h-1.5 rounded-full bg-brand-500" style={{ width: `${Math.min(100, (b.available / Math.max(b.entitlement, 1)) * 100)}%` }} /></div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-4 lg:col-span-2 lg:grid-cols-3">
          <StatCard label="Total applications" value={d.stats.total} icon={<Layers className="h-5 w-5" />} tone="blue" />
          <StatCard label="Drafts" value={d.stats.drafts} icon={<FileEdit className="h-5 w-5" />} tone="slate" />
          <StatCard label="Pending approval" value={d.stats.pending_approval} icon={<Clock className="h-5 w-5" />} tone="violet" />
          <StatCard label="Submitted" value={d.stats.submitted} icon={<FileText className="h-5 w-5" />} tone="amber" />
          <StatCard label="Approved" value={d.stats.approved} icon={<CheckCircle2 className="h-5 w-5" />} tone="green" />
          <StatCard label="Rejected" value={d.stats.rejected} icon={<XCircle className="h-5 w-5" />} tone="red" />
        </div>
      </div>

      <div className="card mb-6 p-5">
        <p className="mb-3 text-sm font-semibold text-slate-900">Quick actions</p>
        <div className="flex flex-wrap gap-2">
          <button className="btn-primary" onClick={() => startPrompt("I want to apply for annual leave")}><CalendarDays className="h-4 w-4" />Apply for Leave</button>
          <button className="btn-secondary" onClick={() => startPrompt("I'd like to raise a general business request")}><Briefcase className="h-4 w-4" />Submit Business Form</button>
          <button className="btn-secondary" onClick={() => startPrompt("Can you check my remaining leave balance?")}><Clock className="h-4 w-4" />Check Leave Balance</button>
          <button className="btn-secondary" disabled={!d.latest_draft}
            onClick={() => d.latest_draft && api.post<{ conversation_id: string }>(`/api/applications/${d.latest_draft.id}/resume`).then((r) => navigate(`assistant?c=${r.conversation_id}`))}>
            <FileEdit className="h-4 w-4" />Continue Draft{d.latest_draft ? `: ${d.latest_draft.form_name}` : ""}
          </button>
          {isApprover && d.approvals_waiting > 0 && (
            <button className="btn-secondary border-violet-300 text-violet-700" onClick={() => navigate("approvals")}>
              <CheckCircle2 className="h-4 w-4" />{d.approvals_waiting} approval{d.approvals_waiting > 1 ? "s" : ""} waiting
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <div className="card lg:col-span-3">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
            <p className="text-sm font-semibold text-slate-900">Recent activity</p>
            <button className="btn-ghost text-xs" onClick={() => navigate("applications")}>View all <ArrowRight className="h-3.5 w-3.5" /></button>
          </div>
          {d.recent_activity.length === 0 ? <Empty title="No activity yet" hint="Start a conversation with the assistant." /> : (
            <ul className="divide-y divide-slate-100">
              {d.recent_activity.map((a) => (
                <li key={a.application_id} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-slate-800">{a.form_name} {a.reference && <span className="font-normal text-slate-400">· {a.reference}</span>}</p>
                    <p className="truncate text-xs text-slate-500">{a.stage || "—"} · updated {fmtDate(a.updated_at, true)}</p>
                  </div>
                  <StatusBadge status={a.status} />
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="card lg:col-span-2">
          <div className="border-b border-slate-100 px-5 py-3"><p className="text-sm font-semibold text-slate-900">Frequently used forms</p></div>
          <ul className="divide-y divide-slate-100">
            {d.frequent_forms.map((f) => {
              const Icon = FORM_ICON[f.id] || FileText;
              return (
                <li key={f.id}>
                  <button className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-slate-50" onClick={() => navigate(`assistant?new=1&form=${f.id}`)}>
                    <div className="rounded-lg bg-slate-100 p-2 text-slate-600"><Icon className="h-4 w-4" /></div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-slate-800">{f.name}</p>
                      <p className="truncate text-xs text-slate-500">{f.description}</p>
                    </div>
                    <ArrowRight className="h-4 w-4 text-slate-300" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
