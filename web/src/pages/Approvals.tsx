import { useEffect, useState } from "react";
import { Check, ClipboardCheck, MessageSquareReply, X } from "lucide-react";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { ago, fmtDate, sentence } from "../lib/format";
import { Avatar, Button, Card, cx, Drawer, Empty, inputCls, Spinner, StatusBadge } from "../components/ui";
import { ApplicationDetail, type Application, type Approval } from "../components/ApplicationDetail";

interface Item {
  approval: Approval & { applicationId: string };
  application: Application;
  employee: { name: string; department: string; avatarColor: string; jobTitle: string };
  chain: Approval[];
}

function summary(a: Application) {
  const d = a.data;
  if (a.formId === "leave_application") return `${sentence(String(d.leave_type ?? ""))} leave · ${fmtDate(d.start_date)}${d.end_date !== d.start_date ? ` – ${fmtDate(d.end_date)}` : ""} · ${d.number_of_days} day(s) · “${d.reason}”`;
  if (a.formId === "it_access_request") return `${String(d.system ?? "").replace(/_/g, " ")} · ${String(d.access_level ?? "").replace(/_/g, " ")} · ${d.access_duration}${d.expiry_date ? ` until ${fmtDate(d.expiry_date)}` : ""}`;
  if (a.formId === "expense_claim") return `${d.currency} ${d.amount} · ${d.expense_category} · “${d.description}”`;
  return `${d.request_title ?? ""}${d.priority ? ` · ${d.priority} priority` : ""}${d.estimated_cost ? ` · USD ${d.estimated_cost}` : ""}`;
}

export function Approvals() {
  const { toast } = useSession();
  const [items, setItems] = useState<Item[] | null>(null);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<Item | null>(null);
  const load = () => api<Item[]>("/approvals").then(setItems).catch((e) => toast(e.message, "error"));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const decide = async (it: Item, decision: "approve" | "reject" | "request_info") => {
    setBusy(`${it.approval.id}:${decision}`);
    try {
      await api(`/approvals/${it.approval.id}/decision`, { body: { decision, comment: comments[it.approval.id] || undefined } });
      toast(decision === "approve" ? `Approved ${it.application.reference}` : decision === "reject" ? `Rejected ${it.application.reference}` : `Asked ${it.employee.name} for more information`, "success");
      load();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(null);
    }
  };

  const pending = (items ?? []).filter((i) => i.approval.status === "pending");
  const other = (items ?? []).filter((i) => i.approval.status !== "pending");

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Approvals</h1>
        <p className="mt-1 text-sm text-slate-500">Simulated approver inbox. Decisions resume the employee's paused workflow and post an update in their conversation.</p>
      </div>
      {!items ? <Spinner /> : (
        <>
          <Card title={`Waiting for you (${pending.length})`} padded={false}>
            {pending.length === 0 ? <Empty icon={<ClipboardCheck className="size-8" />} title="You're all caught up" text="New requests that need your approval will appear here." /> : (
              <ul className="divide-y divide-slate-100">
                {pending.map((it) => (
                  <li key={it.approval.id} className="space-y-3 px-5 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 gap-3">
                        <Avatar name={it.employee.name} color={it.employee.avatarColor} />
                        <div className="min-w-0">
                          <p className="text-sm text-slate-900"><span className="font-medium">{it.employee.name}</span> · {it.application.formName}</p>
                          <p className="text-sm text-slate-600">{summary(it.application)}</p>
                          <p className="mt-0.5 text-xs text-slate-500">{it.application.reference} · step {it.approval.step} of {it.chain.length} · {it.approval.reason} · requested {ago(it.approval.requestedAt)}</p>
                        </div>
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => setOpen(it)}>View details</Button>
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <input className={cx(inputCls, "sm:flex-1")} placeholder="Comment (required to reject or request information)" value={comments[it.approval.id] ?? ""} onChange={(e) => setComments((c) => ({ ...c, [it.approval.id]: e.target.value }))} aria-label="Approval comment" />
                      <div className="flex gap-2">
                        <Button variant="success" size="sm" loading={busy === `${it.approval.id}:approve`} onClick={() => decide(it, "approve")} icon={<Check className="size-3.5" />}>Approve</Button>
                        <Button variant="danger" size="sm" loading={busy === `${it.approval.id}:reject`} disabled={!comments[it.approval.id]?.trim()} onClick={() => decide(it, "reject")} icon={<X className="size-3.5" />}>Reject</Button>
                        <Button size="sm" loading={busy === `${it.approval.id}:request_info`} disabled={!comments[it.approval.id]?.trim()} onClick={() => decide(it, "request_info")} icon={<MessageSquareReply className="size-3.5" />}>Ask for info</Button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Decided and in progress" padded={false}>
            {other.length === 0 ? <Empty title="No history yet" /> : (
              <ul className="divide-y divide-slate-100">
                {other.map((it) => (
                  <li key={it.approval.id} className="flex cursor-pointer items-center justify-between gap-3 px-5 py-3 hover:bg-slate-50" onClick={() => setOpen(it)}>
                    <div className="min-w-0">
                      <p className="truncate text-sm text-slate-900">{it.employee.name} · {it.application.formName} <span className="font-mono text-xs text-slate-500">{it.application.reference}</span></p>
                      <p className="truncate text-xs text-slate-500">{it.approval.comment ?? it.approval.reason}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={it.approval.status} />
                      <span className="text-xs text-slate-400">{ago(it.approval.decidedAt ?? it.approval.requestedAt)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
      <Drawer open={!!open} onClose={() => setOpen(null)} title={open ? `${open.application.formName} · ${open.application.reference}` : ""}>
        {open && <ApplicationDetail id={open.application.id} />}
        {open && <p className="mt-4 text-xs text-slate-400">Applicant: {open.employee.name}, {sentence(open.employee.jobTitle)}</p>}
      </Drawer>
    </div>
  );
}
