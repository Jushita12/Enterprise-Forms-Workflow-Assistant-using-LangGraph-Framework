import { useEffect, useMemo, useState } from "react";
import { FolderKanban, Play, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { navigate, useSession } from "../lib/session";
import { fmtDate, fmtDateTime } from "../lib/format";
import { Button, Card, cx, Drawer, Empty, Spinner, StatusBadge, Table } from "../components/ui";
import { ApplicationDetail, type Application } from "../components/ApplicationDetail";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "draft", label: "Drafts", match: ["draft", "awaiting_confirmation", "failed"] },
  { id: "pending", label: "Pending", match: ["pending_approval", "submitted"] },
  { id: "approved", label: "Approved", match: ["approved"] },
  { id: "rejected", label: "Rejected", match: ["rejected"] },
  { id: "cancelled", label: "Cancelled", match: ["cancelled"] },
];

export function Applications() {
  const { toast } = useSession();
  const [apps, setApps] = useState<Application[] | null>(null);
  const [filter, setFilter] = useState("all");
  const [open, setOpen] = useState<Application | null>(null);
  const load = () => api<Application[]>("/applications").then(setApps).catch((e) => toast(e.message, "error"));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown = useMemo(() => {
    const f = FILTERS.find((x) => x.id === filter);
    return (apps ?? []).filter((a) => (f?.match ? f.match.includes(a.status) : true));
  }, [apps, filter]);

  const resume = async (a: Application) => {
    try {
      const r = await api<{ conversationId: string }>(`/applications/${a.id}/resume`, { body: {} });
      navigate(`assistant/${r.conversationId}`);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  const cancel = async (a: Application) => {
    const verb = a.status === "pending_approval" ? "Withdraw" : "Cancel";
    if (!window.confirm(`${verb} ${a.reference}? This can't be undone.`)) return;
    try {
      await api(`/applications/${a.id}/cancel`, { body: {} });
      toast(`${a.reference} ${verb === "Withdraw" ? "withdrawn" : "cancelled"}`, "success");
      setOpen(null);
      load();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  const canResume = (a: Application) => ["draft", "awaiting_confirmation", "failed"].includes(a.status) && !!a.workflowId;
  const canCancel = (a: Application) => ["draft", "awaiting_confirmation", "failed", "pending_approval"].includes(a.status);

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">My applications</h1>
        <p className="mt-1 text-sm text-slate-500">Everything you've started or submitted. Only you (and your approvers) can see these.</p>
      </div>
      <Card padded={false}>
        <div className="flex flex-wrap gap-1 border-b border-slate-100 px-4 py-2.5">
          {FILTERS.map((f) => {
            const n = f.match ? (apps ?? []).filter((a) => f.match!.includes(a.status)).length : apps?.length ?? 0;
            return (
              <button key={f.id} onClick={() => setFilter(f.id)} className={cx("rounded-md px-3 py-1.5 text-sm", filter === f.id ? "bg-slate-900 font-medium text-white" : "text-slate-600 hover:bg-slate-100")}>
                {f.label} <span className={cx("ml-1 text-xs", filter === f.id ? "text-slate-300" : "text-slate-400")}>{n}</span>
              </button>
            );
          })}
        </div>
        {!apps ? <div className="p-8"><Spinner /></div> : (
          <Table
            head={["Reference", "Form", "Submitted", "Status", "Approval stage", "Last updated", ""]}
            empty={shown.length === 0 ? <Empty icon={<FolderKanban className="size-8" />} title="Nothing here yet" text="Applications you start in the assistant appear here." /> : null}
          >
            {shown.map((a) => (
              <tr key={a.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setOpen(a)}>
                <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-700">{a.reference}</td>
                <td className="px-4 py-3">
                  <p className="text-slate-900">{a.formName}</p>
                  {a.startDate && <p className="text-xs text-slate-500">{fmtDate(a.startDate)}{a.endDate && a.endDate !== a.startDate ? ` – ${fmtDate(a.endDate)}` : ""}{a.days ? ` · ${a.days} day${a.days === 1 ? "" : "s"}` : ""}</p>}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-slate-600">{a.submittedAt ? fmtDate(a.submittedAt) : "—"}</td>
                <td className="px-4 py-3"><StatusBadge status={a.status} /></td>
                <td className="max-w-[16rem] truncate px-4 py-3 text-slate-600">{a.approvalStage ?? "—"}</td>
                <td className="whitespace-nowrap px-4 py-3 text-slate-500">{fmtDateTime(a.updatedAt)}</td>
                <td className="whitespace-nowrap px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                  <div className="flex justify-end gap-1.5">
                    {canResume(a) && <Button size="sm" onClick={() => resume(a)} icon={<Play className="size-3.5" />}>Continue</Button>}
                    {canCancel(a) && <Button size="sm" variant="ghost" onClick={() => cancel(a)} aria-label={`Cancel ${a.reference}`} icon={<Trash2 className="size-3.5" />} />}
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <Drawer open={!!open} onClose={() => setOpen(null)} title={open ? `${open.formName} · ${open.reference}` : ""}>
        {open && (
          <ApplicationDetail
            id={open.id}
            onChanged={load}
            actions={(d) => (
              <div className="flex gap-2 border-t border-slate-100 pt-4">
                {canResume(d.application) && <Button variant="primary" onClick={() => resume(d.application)} icon={<Play className="size-4" />}>Continue in assistant</Button>}
                {canCancel(d.application) && <Button variant="danger" onClick={() => cancel(d.application)} icon={<Trash2 className="size-4" />}>{d.application.status === "pending_approval" ? "Withdraw" : "Cancel"}</Button>}
              </div>
            )}
          />
        )}
      </Drawer>
    </div>
  );
}
