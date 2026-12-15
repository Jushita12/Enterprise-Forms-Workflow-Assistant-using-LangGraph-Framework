import { useEffect, useState } from "react";
import { ArrowRight, CalendarDays, CheckCircle2, ClipboardCheck, Clock3, FileText, FolderOpen, Gauge, KeyRound, Receipt, Briefcase, XCircle, Sparkles, PenLine } from "lucide-react";
import { api } from "../lib/api";
import { navigate, staticPreview, useSession } from "../lib/session";
import { ago, fmtDate, sentence } from "../lib/format";
import { Avatar, Button, Card, Empty, Spinner, Stat, StatusBadge } from "../components/ui";
import { queuePrompt } from "./Assistant";

interface DashboardData {
  stats: { total: number; drafts: number; pending: number; approved: number; rejected: number; submitted: number };
  drafts: Array<{ id: string; reference: string; formName: string; updatedAt: string; status: string }>;
  recent: Array<{ event: string; detail: string | null; at: string; reference: string; form_name: string; actor: string | null }>;
  frequentForms: Array<{ form_id: string; form_name: string; n: number }>;
  pendingForMe: number;
  balances: Array<{ leaveType: string; entitled: number; used: number; pending: number; available: number }>;
}

const FORM_ICONS: Record<string, typeof FileText> = { calendar: CalendarDays, key: KeyRound, briefcase: Briefcase, receipt: Receipt };
const LEAVE_LABEL: Record<string, string> = { annual: "Annual", sick: "Sick", emergency: "Emergency", parental: "Parental", unpaid: "Unpaid", other: "Other" };
const PREVIEW_DATA: DashboardData = {
  stats: { total: 3, drafts: 1, pending: 1, approved: 1, rejected: 0, submitted: 0 },
  drafts: [{ id: "demo-draft", reference: "REQ-2026-0142", formName: "Annual leave request", updatedAt: new Date().toISOString(), status: "draft" }],
  recent: [
    { event: "approved", detail: "Approved by Daniel Lee", at: new Date().toISOString(), reference: "REQ-2026-0138", form_name: "IT access request", actor: "Daniel Lee" },
    { event: "submitted", detail: "Awaiting manager review", at: new Date().toISOString(), reference: "REQ-2026-0140", form_name: "Business request", actor: null },
  ],
  frequentForms: [{ form_id: "leave", form_name: "Leave request", n: 2 }],
  pendingForMe: 0,
  balances: [],
};

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export function Dashboard() {
  const { me, toast } = useSession();
  const [data, setData] = useState<DashboardData | null>(staticPreview ? PREVIEW_DATA : null);

  useEffect(() => {
    if (staticPreview) return;
    api<DashboardData>("/dashboard").then(setData).catch((e) => toast(e.message, "error"));
  }, [toast]);

  const ask = (prompt: string) => {
    if (staticPreview) return;
    queuePrompt(prompt);
    navigate("assistant");
  };
  const resume = async (id: string) => {
    if (staticPreview) return;
    try {
      const r = await api<{ conversationId: string }>(`/applications/${id}/resume`, { body: {} });
      navigate(`assistant/${r.conversationId}`);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };

  if (!me) return null;
  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{greeting()}, {me.name.split(" ")[0]}</h1>
          <p className="mt-1 text-sm text-slate-500">{staticPreview ? "Explore the interface with sample data." : "Start a request in plain language, or pick up where you left off."}</p>
        </div>
        <Button variant="primary" icon={<Sparkles className="size-4" />} onClick={() => navigate("assistant")} disabled={staticPreview}>{staticPreview ? "Assistant unavailable" : "Ask the assistant"}</Button>
      </div>

      {staticPreview && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          This is a static preview with sample data. Connect the backend to enable the assistant, forms, and live application data.
        </div>
      )}

      {data && data.pendingForMe > 0 && (
        <a href="#/approvals" className="flex items-center justify-between rounded-xl border border-violet-200 bg-violet-50 px-5 py-3 text-sm text-violet-900 hover:bg-violet-100">
          <span className="flex items-center gap-2"><ClipboardCheck className="size-4" /> {data.pendingForMe} request{data.pendingForMe === 1 ? " is" : "s are"} waiting for your approval</span>
          <ArrowRight className="size-4" />
        </a>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Total applications" value={data?.stats.total ?? "–"} icon={<FileText className="size-4" />} tone="brand" />
        <Stat label="Drafts" value={data?.stats.drafts ?? "–"} icon={<PenLine className="size-4" />} />
        <Stat label="Pending approval" value={data?.stats.pending ?? "–"} icon={<Clock3 className="size-4" />} tone="violet" />
        <Stat label="Approved" value={data?.stats.approved ?? "–"} icon={<CheckCircle2 className="size-4" />} tone="emerald" hint={data ? `${data.stats.submitted} more submitted for processing` : undefined} />
        <Stat label="Rejected" value={data?.stats.rejected ?? "–"} icon={<XCircle className="size-4" />} tone="red" />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Quick actions">
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                { label: "Apply for leave", text: "Annual, sick, emergency and more", icon: CalendarDays, prompt: "I want to apply for leave." },
                { label: "Submit business form", text: "Facilities, purchases, travel, training", icon: Briefcase, prompt: "I need to submit a business form." },
                { label: "Check leave balance", text: "See what you have left this year", icon: Gauge, prompt: "Can you check my remaining leave balance?" },
                { label: "Continue draft", text: "Pick up an unfinished application", icon: FolderOpen, prompt: "I started an application earlier. Can I continue it?" },
              ].map((q) => (
                <button key={q.label} onClick={() => ask(q.prompt)} disabled={staticPreview} className="group flex items-start gap-3 rounded-lg border border-slate-200 p-3.5 text-left transition hover:border-brand-200 hover:bg-brand-50/40 disabled:cursor-not-allowed disabled:opacity-70">
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-600 group-hover:bg-white"><q.icon className="size-4.5" /></span>
                  <span>
                    <span className="block text-sm font-medium text-slate-900">{q.label}</span>
                    <span className="block text-xs text-slate-500">{q.text}</span>
                  </span>
                </button>
              ))}
            </div>
          </Card>

          <Card title="Unfinished drafts" action={<a href="#/applications" className="text-xs font-medium text-brand-600 hover:underline">All applications</a>} padded={false}>
            {!data ? <div className="p-6"><Spinner /></div> : data.drafts.length === 0 ? (
              <Empty title="No drafts" text="Anything you start in the assistant is saved automatically, so you can come back to it later." />
            ) : (
              <ul className="divide-y divide-slate-100">
                {data.drafts.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-slate-900">{d.formName}</p>
                      <p className="text-xs text-slate-500">{d.reference} · updated {ago(d.updatedAt)}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <StatusBadge status={d.status} />
                      <Button size="sm" onClick={() => resume(d.id)} disabled={staticPreview}>Continue</Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Recent activity" padded={false}>
            {!data ? <div className="p-6"><Spinner /></div> : data.recent.length === 0 ? <Empty title="No activity yet" /> : (
              <ol className="divide-y divide-slate-100">
                {data.recent.map((r, i) => (
                  <li key={i} className="flex items-start gap-3 px-5 py-3">
                    <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand-500" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-slate-800">
                        <span className="font-medium">{sentence(r.event)}</span> · {r.form_name} <span className="text-slate-500">({r.reference})</span>
                      </p>
                      {r.detail && <p className="truncate text-xs text-slate-500">{r.actor ? `${r.actor}: ` : ""}{r.detail}</p>}
                    </div>
                    <span className="shrink-0 text-xs text-slate-400">{ago(r.at)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="Your profile">
            <div className="flex items-center gap-3">
              <Avatar name={me.name} color={me.avatarColor} size="size-11" />
              <div className="min-w-0">
                <p className="font-medium text-slate-900">{me.name}</p>
                <p className="truncate text-xs text-slate-500">{me.jobTitle}</p>
              </div>
            </div>
            <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-slate-500">Employee ID</dt><dd className="font-mono text-xs leading-5 text-slate-800">{me.id}</dd>
              <dt className="text-slate-500">Department</dt><dd className="text-slate-800">{me.department}</dd>
              <dt className="text-slate-500">Manager</dt><dd className="text-slate-800">{me.managerName ?? "—"}</dd>
              <dt className="text-slate-500">Email</dt><dd className="truncate text-slate-800">{me.email}</dd>
              <dt className="text-slate-500">Status</dt><dd className="text-slate-800">{sentence(me.employmentStatus)}{me.requiresAdditionalApproval ? " · extra approval" : ""}</dd>
            </dl>
          </Card>

          <Card title="Leave balance" action={<span className="text-xs text-slate-400">as of {fmtDate(new Date().toISOString())}</span>}>
            <div className="space-y-3.5">
              {me.balances.filter((b) => b.entitled > 0).map((b) => {
                const pctUsed = Math.min(100, (b.used / b.entitled) * 100);
                const pctPending = Math.min(100 - pctUsed, (b.pending / b.entitled) * 100);
                return (
                  <div key={b.leaveType}>
                    <div className="flex items-baseline justify-between text-sm">
                      <span className="text-slate-700">{LEAVE_LABEL[b.leaveType] ?? b.leaveType}</span>
                      <span className="tabular-nums text-slate-900"><span className="font-semibold">{b.available}</span><span className="text-slate-400"> / {b.entitled} days</span></span>
                    </div>
                    <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-slate-100">
                      <div className="bg-brand-500" style={{ width: `${pctUsed}%` }} />
                      <div className="bg-violet-300" style={{ width: `${pctPending}%` }} />
                    </div>
                  </div>
                );
              })}
              <p className="flex gap-4 pt-1 text-[11px] text-slate-500">
                <span className="flex items-center gap-1"><span className="size-2 rounded-full bg-brand-500" /> Used</span>
                <span className="flex items-center gap-1"><span className="size-2 rounded-full bg-violet-300" /> Pending approval</span>
              </p>
            </div>
          </Card>

          <Card title="Forms you can use" padded={false}>
            <ul className="divide-y divide-slate-100">
              {me.forms.map((f) => {
                const Icon = FORM_ICONS[f.icon ?? ""] ?? FileText;
                const used = data?.frequentForms.find((x) => x.form_id === f.id)?.n ?? 0;
                return (
                  <li key={f.id}>
                    <button disabled={!f.allowed || staticPreview} onClick={() => ask(`I want to start a ${f.name}.`)} className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60">
                      <Icon className="size-4 text-slate-400" />
                      <span className="flex-1 text-sm text-slate-800">{f.name}</span>
                      {!f.allowed ? <span className="text-[11px] text-slate-400">No access</span> : used > 0 ? <span className="text-[11px] text-slate-400">used {used}×</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}
