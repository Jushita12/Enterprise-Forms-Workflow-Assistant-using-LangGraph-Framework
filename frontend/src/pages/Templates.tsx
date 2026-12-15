import { useEffect, useState } from "react";
import { Lock, Plus, Wrench } from "lucide-react";
import { useApp } from "../App";
import { api } from "../lib/api";
import { cx, Modal, PageHeader, Spinner, StatusBadge } from "../lib/ui";

const EXAMPLE = {
  id: "training_request",
  name: "Training Request",
  description: "Request approval to attend an external course.",
  category: "HR",
  permission: "forms.business",
  keywords: ["training", "course", "certification", "workshop"],
  submission: { destination: "Learning & Development", tool: "submit_business_form", reference_prefix: "TR" },
  approval: { approver: "manager", rules: [{ when: { field: "course_fee", gt: 1000 }, reason: "Courses above 1,000 need approval" }] },
  fields: [
    { id: "course_name", label: "Course name", type: "text", required: true, question: "Which course do you want to attend?" },
    { id: "provider", label: "Provider", type: "dropdown", required: true, options: ["Coursera", "AWS Training", "Udemy", "Other"], question: "Who runs the course?" },
    { id: "course_fee", label: "Course fee (MYR)", type: "number", required: true, question: "What does it cost?", validation: { min: 0 } },
    { id: "start_date", label: "Course start", type: "date", required: true, question: "When does it start?", validation: { not_past: true } },
  ],
};

function cond(c: any) {
  if (!c) return "";
  const subj = c.field || `computed.${c.computed}`;
  if (c.equals !== undefined && c.equals !== null) return `${subj} = ${c.equals}`;
  if (c.in) return `${subj} in [${c.in.join(", ")}]`;
  if (c.gt !== undefined && c.gt !== null) return `${subj} > ${c.gt}`;
  return JSON.stringify(c);
}

export default function Templates() {
  const { isAdmin, navigate } = useApp();
  const [tpls, setTpls] = useState<any[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [json, setJson] = useState(JSON.stringify(EXAMPLE, null, 2));
  const [err, setErr] = useState<string | null>(null);
  const [tools, setTools] = useState<any[] | null>(null);

  const load = () => api.get<any[]>("/api/templates").then((t) => { setTpls(t); if (!sel && t.length) setSel(t[0].id); });
  useEffect(() => { load(); if (isAdmin) api.get<any[]>("/api/tools").then(setTools).catch(() => {}); }, [isAdmin]);

  const t = tpls?.find((x) => x.id === sel);

  const save = async () => {
    setErr(null);
    try {
      const def = JSON.parse(json);
      await api.post("/api/templates", def);
      setAdding(false);
      setSel(def.id);
      load();
    } catch (e: any) { setErr(e.message); }
  };

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Form Templates" subtitle="Forms are configuration, not code. The assistant reads these templates to decide what to ask, validate and submit."
        actions={isAdmin ? <button className="btn-primary" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />Add template</button> : undefined} />
      {!tpls ? <div className="flex justify-center p-10"><Spinner /></div> : (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-2">
            {tpls.map((x) => (
              <button key={x.id} onClick={() => setSel(x.id)}
                className={cx("card block w-full p-4 text-left", sel === x.id ? "border-brand-400 ring-2 ring-brand-100" : "hover:border-slate-300")}>
                <div className="flex items-center justify-between">
                  <p className="font-semibold text-slate-900">{x.name}</p>
                  {!x.accessible && <Lock className="h-4 w-4 text-slate-400" aria-label="Not available to you" />}
                </div>
                <p className="mt-0.5 text-xs text-slate-500">{x.description}</p>
                <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">{x.category}</span>
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">{x.fields.length} fields</span>
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">source: {x.source}</span>
                </div>
              </button>
            ))}
          </div>
          {t && (
            <div className="card p-5 lg:col-span-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-lg font-semibold text-slate-900">{t.name}</h2>
                  <p className="text-sm text-slate-500">ID <span className="font-mono">{t.id}</span> · permission <span className="font-mono">{t.permission || "none"}</span> · destination {t.submission.destination}</p>
                </div>
                {t.accessible ? <button className="btn-primary" onClick={() => navigate(`assistant?new=1&form=${t.id}`)}>Start this form</button>
                  : <StatusBadge status="blocked" />}
              </div>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className="th">Field</th><th className="th">Type</th><th className="th">Required</th><th className="th">Rules</th></tr></thead>
                  <tbody>
                    {t.fields.map((f: any) => (
                      <tr key={f.id}>
                        <td className="td"><p className="font-medium">{f.label}</p><p className="font-mono text-xs text-slate-400">{f.id}</p></td>
                        <td className="td"><span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs">{f.type}</span></td>
                        <td className="td text-xs">{f.readonly ? "auto (profile/computed)" : f.required ? "Yes" : f.required_if ? <span className="text-amber-700">If {cond(f.required_if)}</span> : "Optional"}</td>
                        <td className="td text-xs text-slate-600">
                          {f.options?.length > 0 && <p>Options: {f.options.map((o: any) => o.label).join(", ")}</p>}
                          {Object.entries(f.validation || {}).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => <p key={k}>{k}: {String(v)}</p>)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mt-4 grid gap-3 md:grid-cols-2">
                <div className="rounded-lg bg-violet-50 p-3 text-sm">
                  <p className="font-semibold text-violet-900">Approval rules ({t.approval.approver})</p>
                  {t.approval.rules.length === 0 && !t.rules_module ? <p className="text-violet-700">No approval needed by default.</p> : (
                    <ul className="mt-1 list-disc pl-4 text-violet-800">
                      {t.approval.rules.map((r: any, i: number) => <li key={i}>{cond(r.when)}: {r.reason}</li>)}
                      {t.rules_module === "leave" && <li>Leave policy (Settings → Workflow): duration threshold and leave types</li>}
                    </ul>
                  )}
                </div>
                <div className="rounded-lg bg-slate-50 p-3 text-sm">
                  <p className="font-semibold text-slate-800">Intent keywords</p>
                  <p className="mt-1 text-slate-600">{t.keywords.join(", ")}</p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {isAdmin && tools && (
        <div className="card mt-8 overflow-x-auto">
          <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-3"><Wrench className="h-4 w-4 text-slate-500" /><p className="text-sm font-semibold">Tool registry (harness)</p></div>
          <table className="w-full">
            <thead><tr><th className="th">Tool</th><th className="th">Permission</th><th className="th">Policy</th><th className="th">Calls</th><th className="th">Status</th></tr></thead>
            <tbody>
              {tools.map((x) => (
                <tr key={x.name}>
                  <td className="td"><p className="font-mono text-xs font-semibold">{x.name}</p><p className="text-xs text-slate-500">{x.description}</p></td>
                  <td className="td font-mono text-xs">{x.permission || "—"}</td>
                  <td className="td text-xs">{[x.requires_confirmation && "needs confirmation", x.side_effect && "side effect", x.allowed_stages && `stage: ${x.allowed_stages.join("/")}`].filter(Boolean).join(" · ") || "read-only"}</td>
                  <td className="td text-xs">{x.stats.calls} ({x.stats.ok} ok, {x.stats.errors} err, {x.stats.blocked} blocked)</td>
                  <td className="td"><StatusBadge status={x.stats.last_status === "idle" ? "started" : x.stats.last_status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={adding} onClose={() => setAdding(false)} title="Add form template (JSON)" wide>
        <p className="mb-2 text-sm text-slate-500">Paste a template definition. It is validated against the template schema and becomes available to the assistant immediately, with no code changes.</p>
        <textarea className="input h-96 font-mono text-xs" value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
        {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
        <div className="mt-3 flex justify-end gap-2"><button className="btn-secondary" onClick={() => setAdding(false)}>Cancel</button><button className="btn-primary" onClick={save}>Save template</button></div>
      </Modal>
    </div>
  );
}
