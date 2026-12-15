import { useEffect, useState } from "react";
import { Briefcase, CalendarDays, FilePlus2, FileText, KeyRound, Lock, Receipt } from "lucide-react";
import { api } from "../lib/api";
import { navigate, useSession } from "../lib/session";
import { fmtDateTime } from "../lib/format";
import { Button, Card, cx, Drawer, inputCls, StatusBadge, Table } from "../components/ui";
import { queuePrompt } from "./Assistant";

interface Field { key: string; label: string; type: string; required?: boolean; showWhen?: unknown; requiredWhen?: unknown; options?: Array<{ value: string; label: string; flags?: string[] }>; profileSource?: string; computed?: boolean; readOnly?: boolean; prompt: string }
interface Template { id: string; name: string; description: string; category: string; version: number; icon?: string; permission: string; workflowType: string; fields: Field[]; approvalRules: Array<{ id: string; reason: string; approver: string; when: unknown }>; rules: string[]; submission: { destination: string; referencePrefix: string }; intent: { keywords: string[]; examples: string[] } }

const ICONS: Record<string, typeof FileText> = { calendar: CalendarDays, key: KeyRound, briefcase: Briefcase, receipt: Receipt };

const EXAMPLE = {
  id: "training_request",
  name: "Training Request",
  description: "Request approval and budget for a course, certification or conference.",
  category: "People",
  version: 1,
  icon: "briefcase",
  permission: "forms.business",
  workflowType: "business",
  rules: [],
  submission: { destination: "people.learning-and-development", referencePrefix: "TR" },
  intent: { keywords: ["training", "course", "certification", "conference"], examples: ["I want to attend a conference"] },
  fields: [
    { key: "course_name", label: "Course or event", type: "text", required: true, prompt: "Which course, certification or conference is it?" },
    { key: "provider", label: "Provider", type: "text", required: true, prompt: "Who runs it?" },
    { key: "start_date", label: "Start date", type: "date", required: true, prompt: "When does it start?", validation: { notInPast: true } },
    { key: "cost", label: "Cost (USD)", type: "number", required: true, prompt: "How much does it cost in USD?", validation: { min: 0 } },
    { key: "justification", label: "How it helps your role", type: "longtext", required: true, prompt: "How will this help in your role?", validation: { minLength: 10 } },
  ],
  approvalRules: [{ id: "cost", when: { field: "cost", op: "gt", value: 1000 }, reason: "Training above USD 1,000 requires manager approval", approver: "manager" }],
};

function describeCond(c: any): string {
  if (!c) return "";
  if (c.all) return c.all.map(describeCond).join(" and ");
  if (c.any) return c.any.map(describeCond).join(" or ");
  if (c.profile) return `profile.${c.profile} ${c.op} ${c.value ?? ""}`;
  const v = Array.isArray(c.value) ? c.value.join("/") : c.value;
  return `${c.field} ${({ eq: "=", neq: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤", in: "in", notIn: "not in", optionFlag: "is", truthy: "is set", falsy: "is empty" } as Record<string, string>)[c.op] ?? c.op} ${v ?? ""}`.trim();
}

export function Templates() {
  const { me, toast } = useSession();
  const [templates, setTemplates] = useState<Array<Template & { allowed: boolean; updatedAt: string; enabled?: boolean }>>([]);
  const [open, setOpen] = useState<Template | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const isAdmin = !!me?.permissions.includes("admin.templates");

  const load = async () => {
    if (isAdmin) {
      const r = await api<{ templates: Array<{ template: Template; enabled: boolean; updatedAt: string }> }>("/admin/forms");
      setTemplates(r.templates.map((t) => ({ ...t.template, enabled: t.enabled, updatedAt: t.updatedAt, allowed: me!.permissions.includes(t.template.permission) })));
    } else setTemplates(await api("/forms"));
  };
  useEffect(() => {
    load().catch((e) => toast(e.message, "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async () => {
    if (!editor) return;
    setSaving(true);
    try {
      const t = await api<Template>("/admin/forms", { body: JSON.parse(editor) });
      toast(`Saved template ${t.name}`, "success");
      setEditor(null);
      await load();
    } catch (e) {
      toast(e instanceof SyntaxError ? `Invalid JSON: ${e.message}` : (e as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };
  const toggle = async (t: Template & { enabled?: boolean }) => {
    await api(`/admin/forms/${t.id}/enabled`, { method: "PATCH", body: { enabled: !t.enabled } });
    await load();
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Form templates</h1>
          <p className="mt-1 text-sm text-slate-500">Forms are configuration, separate from the agent. The assistant reads fields, conditions and approval rules from these templates.</p>
        </div>
        {isAdmin && <Button variant="primary" icon={<FilePlus2 className="size-4" />} onClick={() => setEditor(JSON.stringify(EXAMPLE, null, 2))}>New template</Button>}
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {templates.map((t) => {
          const Icon = ICONS[t.icon ?? ""] ?? FileText;
          return (
            <Card key={t.id} className={cx("flex flex-col", t.enabled === false && "opacity-60")}>
              <div className="flex items-start gap-3">
                <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-600"><Icon className="size-5" /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate font-semibold text-slate-900">{t.name}</h2>
                    {!t.allowed && <Lock className="size-3.5 text-slate-400" aria-label="No access" />}
                  </div>
                  <p className="text-xs text-slate-500">{t.category} · v{t.version} · {t.fields.length} fields</p>
                </div>
                {t.enabled === false && <StatusBadge status="cancelled" label="Disabled" />}
              </div>
              <p className="mt-3 flex-1 text-sm text-slate-600">{t.description}</p>
              <div className="mt-3 flex flex-wrap gap-1">
                {t.approvalRules.slice(0, 3).map((r) => <span key={r.id} className="rounded bg-violet-50 px-1.5 py-0.5 text-[11px] text-violet-700">{r.reason}</span>)}
                {t.rules.map((r) => <span key={r} className="rounded bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-700">rule: {r}</span>)}
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setOpen(t)}>View fields</Button>
                {t.allowed && t.enabled !== false && <Button size="sm" variant="ghost" onClick={() => { queuePrompt(`I want to start a ${t.name}.`); navigate("assistant"); }}>Start in assistant</Button>}
                {isAdmin && <Button size="sm" variant="ghost" onClick={() => setEditor(JSON.stringify(stripMeta(t), null, 2))}>Edit</Button>}
                {isAdmin && <Button size="sm" variant="ghost" onClick={() => toggle(t)}>{t.enabled ? "Disable" : "Enable"}</Button>}
              </div>
            </Card>
          );
        })}
      </div>

      <Drawer open={!!open} onClose={() => setOpen(null)} title={open?.name} width="max-w-4xl">
        {open && (
          <div className="space-y-5">
            <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <div><dt className="text-xs text-slate-500">Form ID</dt><dd className="font-mono text-xs">{open.id}</dd></div>
              <div><dt className="text-xs text-slate-500">Permission</dt><dd className="font-mono text-xs">{open.permission}</dd></div>
              <div><dt className="text-xs text-slate-500">Submits to</dt><dd className="font-mono text-xs">{open.submission.destination}</dd></div>
              <div><dt className="text-xs text-slate-500">Reference prefix</dt><dd className="font-mono text-xs">{open.submission.referencePrefix}</dd></div>
            </dl>
            <Table head={["Field", "Type", "Required", "Condition", "Options / source"]}>
              {open.fields.map((f) => (
                <tr key={f.key} className="align-top">
                  <td className="px-4 py-2.5"><p className="text-slate-900">{f.label}</p><p className="font-mono text-[11px] text-slate-400">{f.key}</p></td>
                  <td className="px-4 py-2.5 text-slate-600">{f.type}</td>
                  <td className="px-4 py-2.5 text-slate-600">{f.required ? "Yes" : f.requiredWhen ? <span className="text-xs">When {describeCond(f.requiredWhen)}</span> : f.computed ? "Calculated" : "No"}</td>
                  <td className="px-4 py-2.5 text-xs text-slate-600">{f.showWhen ? `Shown when ${describeCond(f.showWhen)}` : "—"}</td>
                  <td className="px-4 py-2.5 text-xs text-slate-600">{f.options ? f.options.map((o) => o.label + (o.flags?.length ? ` (${o.flags.join(", ")})` : "")).join(", ") : f.profileSource ? `Profile: ${f.profileSource}` : "—"}</td>
                </tr>
              ))}
            </Table>
            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Approval rules</h3>
              {open.approvalRules.length === 0 && open.rules.length === 0 ? <p className="text-sm text-slate-500">None.</p> : (
                <ul className="space-y-1 text-sm">
                  {open.approvalRules.map((r) => <li key={r.id}>• When {describeCond(r.when)} → {r.approver}: {r.reason}</li>)}
                  {open.rules.includes("leave_policy") && <li>• Leave policy rules (balance, overlaps, thresholds, attachments) come from Settings → Workflow.</li>}
                </ul>
              )}
            </div>
          </div>
        )}
      </Drawer>

      <Drawer open={editor !== null} onClose={() => setEditor(null)} title="Template configuration (JSON)" width="max-w-3xl">
        <p className="mb-3 text-sm text-slate-500">Saved templates are validated against the template schema and become available to the assistant immediately; no code changes needed. Updated {templates[0] ? fmtDateTime(templates[0].updatedAt) : ""}.</p>
        <textarea className={cx(inputCls, "h-[60vh] font-mono text-xs")} value={editor ?? ""} onChange={(e) => setEditor(e.target.value)} spellCheck={false} aria-label="Template JSON" />
        <div className="mt-3 flex gap-2">
          <Button variant="primary" loading={saving} onClick={save}>Validate & save</Button>
          <Button variant="ghost" onClick={() => setEditor(null)}>Cancel</Button>
        </div>
      </Drawer>
    </div>
  );
}

function stripMeta(t: any) {
  const { allowed: _a, updatedAt: _u, enabled: _e, ...rest } = t;
  return rest;
}
