import { useEffect, useState } from "react";
import { AlertTriangle, Database, Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { useApp } from "../App";
import { api } from "../lib/api";
import { cx, LockedPanel, PageHeader, Spinner, Toggle } from "../lib/ui";

const FAILURE_TYPES = [
  ["api_timeout", "API timeout"],
  ["service_unavailable", "Temporary service unavailable"],
  ["invalid_response", "Invalid backend response"],
  ["permission_denied", "Permission denied"],
  ["database_failure", "Database failure"],
  ["submission_timeout_after_success", "Submission timeout after successful processing"],
  ["approval_unavailable", "Approval service unavailable"],
];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function Section({ title, desc, children, onSave, saved }: { title: string; desc?: string; children: any; onSave?: () => void; saved?: boolean }) {
  return (
    <div className="card p-5">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div><h2 className="font-semibold text-slate-900">{title}</h2>{desc && <p className="mt-0.5 text-sm text-slate-500">{desc}</p>}</div>
        {onSave && <button className="btn-primary" onClick={onSave}><Save className="h-4 w-4" />{saved ? "Saved" : "Save"}</button>}
      </div>
      {children}
    </div>
  );
}

function Num({ label, value, onChange, step = 1, min, max }: { label: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number }) {
  return <div><label className="label">{label}</label><input type="number" className="input" value={value} step={step} min={min} max={max} onChange={(e) => onChange(Number(e.target.value))} /></div>;
}

export default function Settings() {
  const { isAdmin, meta, refreshMe } = useApp();
  const [s, setS] = useState<any>(null);
  const [tools, setTools] = useState<string[]>([]);
  const [saved, setSaved] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [policyJson, setPolicyJson] = useState("");
  const [newHol, setNewHol] = useState({ date: "", name: "" });

  const load = () => api.get<any>("/api/settings").then((x) => { setS(x); setPolicyJson(JSON.stringify(x.leave_policy, null, 2)); });
  useEffect(() => {
    if (!isAdmin) return;
    load();
    api.get<any[]>("/api/tools").then((t) => setTools(t.map((x) => x.name)));
  }, [isAdmin]);
  if (!isAdmin) return <LockedPanel what="Settings and test controls" />;
  if (!s) return <div className="flex justify-center p-10"><Spinner /></div>;

  const save = async (key: string, value: any) => {
    setErr(null);
    try {
      await api.put(`/api/settings/${key}`, value);
      setSaved(key);
      setTimeout(() => setSaved(null), 1500);
      load();
      refreshMe();
    } catch (e: any) { setErr(`${key}: ${e.message}`); }
  };
  const upd = (key: string, patch: any) => setS({ ...s, [key]: { ...s[key], ...patch } });
  const a = s.agent, p = s.leave_policy, fs = s.failure_simulation, dev = s.dev;

  const setType = (k: string, patch: any) => upd("leave_policy", { leave_types: { ...p.leave_types, [k]: { ...p.leave_types[k], ...patch } } });

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Settings & Test Controls" subtitle="Administrator-only development settings. Changes apply to the next agent turn without restarting."
        actions={<button className="btn-secondary" onClick={() => api.post("/api/settings/reset-defaults").then(load)}><RotateCcw className="h-4 w-4" />Restore defaults</button>} />
      {err && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}

      <Section title="Agent settings" desc="LLM and execution limits enforced by the harness." onSave={() => save("agent", a)} saved={saved === "agent"}>
        <div className="grid gap-4 md:grid-cols-4">
          <div><label className="label">Model provider</label><input className="input bg-slate-50" value="OpenAI-compatible API" readOnly /></div>
          <div><label className="label">Model name</label><input className="input" value={a.model_name} onChange={(e) => upd("agent", { model_name: e.target.value })} /></div>
          <Num label="Temperature" value={a.temperature} step={0.1} min={0} max={2} onChange={(v) => upd("agent", { temperature: v })} />
          <Num label="Max execution steps" value={a.max_steps} min={10} max={200} onChange={(v) => upd("agent", { max_steps: v })} />
          <Num label="Retry limit" value={a.retry_limit} min={0} max={5} onChange={(v) => upd("agent", { retry_limit: v })} />
          <Num label="Tool timeout (s)" value={a.tool_timeout_seconds} step={0.5} min={0.5} max={60} onChange={(v) => upd("agent", { tool_timeout_seconds: v })} />
          <Num label="Context window (messages)" value={a.context_window_messages} min={2} max={50} onChange={(v) => upd("agent", { context_window_messages: v })} />
          <div className="flex items-end"><Toggle label="Deterministic / mock mode" checked={a.deterministic_mode} onChange={(v) => upd("agent", { deterministic_mode: v })} /></div>
        </div>
        {!meta?.api_key_configured && <p className="mt-3 flex items-center gap-1.5 text-xs text-amber-700"><AlertTriangle className="h-3.5 w-3.5" />No OPENAI_API_KEY is configured, so the deterministic mode is always used. Set it in .env to enable the LLM.</p>}
      </Section>

      <Section title="Leave policy & approval thresholds" desc="Business rules live here, not in prompts." onSave={() => save("leave_policy", p)} saved={saved === "leave_policy"}>
        <div className="grid gap-4 md:grid-cols-4">
          <Num label="Manager approval above (days)" value={p.manager_approval_threshold_days} onChange={(v) => upd("leave_policy", { manager_approval_threshold_days: v })} />
          <Num label="Emergency contact above (days)" value={p.emergency_contact_required_over_days} onChange={(v) => upd("leave_policy", { emergency_contact_required_over_days: v })} />
          <Num label="Max days booked ahead" value={p.max_future_days} onChange={(v) => upd("leave_policy", { max_future_days: v })} />
          <div><Toggle label="Exclude public holidays" checked={p.exclude_public_holidays} onChange={(v) => upd("leave_policy", { exclude_public_holidays: v })} />
            <Toggle label="Allow past dates (default)" checked={p.allow_past_dates} onChange={(v) => upd("leave_policy", { allow_past_dates: v })} /></div>
        </div>
        <div className="mt-3"><label className="label">Weekend days</label>
          <div className="flex gap-1.5">{DAYS.map((d, i) => {
            const on = p.weekend_days.includes(i);
            return <button key={d} onClick={() => upd("leave_policy", { weekend_days: on ? p.weekend_days.filter((x: number) => x !== i) : [...p.weekend_days, i] })}
              className={cx("rounded-md border px-2.5 py-1 text-xs", on ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-200")}>{d}</button>;
          })}</div>
        </div>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Leave type</th><th className="th">Uses balance</th><th className="th">Document required</th><th className="th">Document above (days)</th><th className="th">Always needs approval</th><th className="th">Backdate up to (days)</th></tr></thead>
            <tbody>{Object.entries<any>(p.leave_types).map(([k, t]) => (
              <tr key={k}>
                <td className="td font-medium">{t.label}</td>
                <td className="td"><input type="checkbox" checked={!!t.requires_balance} onChange={(e) => setType(k, { requires_balance: e.target.checked })} /></td>
                <td className="td"><input type="checkbox" checked={!!t.requires_document} onChange={(e) => setType(k, { requires_document: e.target.checked })} /></td>
                <td className="td"><input type="number" className="input w-20 py-1" value={t.requires_document_over_days ?? ""} onChange={(e) => setType(k, { requires_document_over_days: e.target.value === "" ? null : Number(e.target.value) })} /></td>
                <td className="td"><input type="checkbox" checked={!!t.always_requires_approval} onChange={(e) => setType(k, { always_requires_approval: e.target.checked })} /></td>
                <td className="td"><input type="number" className="input w-20 py-1" value={t.allow_past_days ?? 0} onChange={(e) => setType(k, { allow_past_days: Number(e.target.value) })} /></td>
              </tr>))}</tbody>
          </table>
        </div>
        <details className="mt-4">
          <summary className="cursor-pointer text-sm text-slate-600">Advanced: edit the policy as JSON</summary>
          <textarea className="input mt-2 h-64 font-mono text-xs" value={policyJson} onChange={(e) => setPolicyJson(e.target.value)} />
          <button className="btn-secondary mt-2" onClick={() => { try { save("leave_policy", JSON.parse(policyJson)); } catch { setErr("Policy JSON is not valid"); } }}>Save JSON</button>
        </details>
        <p className="mt-3 text-xs text-slate-500">Required fields and conditional form rules are defined per form in Form Templates. Adding a template with an existing id overrides the file version.</p>
      </Section>

      <Section title="Public holiday calendar" desc={s.holidays.calendar} onSave={() => save("holidays", s.holidays)} saved={saved === "holidays"}>
        <div className="flex flex-wrap gap-2">
          {[...s.holidays.holidays].sort((x: any, y: any) => x.date.localeCompare(y.date)).map((h: any) => (
            <span key={h.date + h.name} className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-xs">
              <span className="font-mono">{h.date}</span> {h.name}
              <button aria-label={`Remove ${h.name}`} onClick={() => upd("holidays", { holidays: s.holidays.holidays.filter((x: any) => x !== h) })}><Trash2 className="h-3 w-3 text-slate-400 hover:text-red-500" /></button>
            </span>
          ))}
        </div>
        <div className="mt-3 flex gap-2">
          <input type="date" className="input w-44" value={newHol.date} onChange={(e) => setNewHol({ ...newHol, date: e.target.value })} />
          <input className="input w-64" placeholder="Holiday name" value={newHol.name} onChange={(e) => setNewHol({ ...newHol, name: e.target.value })} />
          <button className="btn-secondary" disabled={!newHol.date || !newHol.name} onClick={() => { upd("holidays", { holidays: [...s.holidays.holidays, newHol] }); setNewHol({ date: "", name: "" }); }}><Plus className="h-4 w-4" />Add</button>
        </div>
      </Section>

      <Section title="Backend simulation" desc="Inject failures into the mock company systems to test retries, idempotency and recovery." onSave={() => save("failure_simulation", fs)} saved={saved === "failure_simulation"}>
        <div className="grid gap-4 md:grid-cols-4">
          <div className="flex items-end"><Toggle label="Enable simulated failures" checked={fs.enabled} onChange={(v) => upd("failure_simulation", { enabled: v })} /></div>
          <div className="md:col-span-2"><label className="label">Failure type</label>
            <select className="input" value={fs.failure_type} onChange={(e) => upd("failure_simulation", { failure_type: e.target.value })}>{FAILURE_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
          <div><label className="label">Failure probability: {Math.round(fs.probability * 100)}%</label>
            <input type="range" min={0} max={1} step={0.05} className="w-full" value={fs.probability} onChange={(e) => upd("failure_simulation", { probability: Number(e.target.value) })} /></div>
          <Num label="Max consecutive failures (0 = unlimited)" value={fs.max_consecutive_failures} min={0} onChange={(v) => upd("failure_simulation", { max_consecutive_failures: v })} />
          <Num label="Simulated latency (ms)" value={fs.slow_ms} min={0} step={100} onChange={(v) => upd("failure_simulation", { slow_ms: v })} />
          <div className="md:col-span-2"><label className="label">Target tools (none selected = all applicable)</label>
            <div className="flex flex-wrap gap-1">{tools.map((t) => {
              const on = fs.target_tools.includes(t);
              return <button key={t} onClick={() => upd("failure_simulation", { target_tools: on ? fs.target_tools.filter((x: string) => x !== t) : [...fs.target_tools, t] })}
                className={cx("rounded border px-1.5 py-0.5 font-mono text-[10px]", on ? "border-red-300 bg-red-50 text-red-700" : "border-slate-200 text-slate-500")}>{t}</button>;
            })}</div></div>
        </div>
        <p className="mt-3 text-xs text-slate-500">Tip: "max consecutive failures = 1" fails once and then lets the harness retry succeed. Use 0 with "submission timeout after successful processing" to see idempotent recovery when you press Retry.</p>
        <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-100 pt-4">
          <button className="btn-danger" onClick={() => confirm("Reset the mock database? All conversations, applications and logs are deleted and sample data is reloaded.") && api.post("/api/settings/reset-database").then(() => { load(); refreshMe(); })}><Database className="h-4 w-4" />Reset mock database</button>
          <button className="btn-secondary" onClick={() => api.post("/api/settings/load-test-data").then(() => setSaved("data"))}><Database className="h-4 w-4" />{saved === "data" ? "Loaded" : "Load test employee data"}</button>
        </div>
      </Section>

      <Section title="Development mode" onSave={() => save("dev", dev)} saved={saved === "dev"}>
        <div className="grid gap-x-8 md:grid-cols-2">
          <Toggle label="Show execution trace under assistant messages" checked={dev.show_trace} onChange={(v) => upd("dev", { show_trace: v })} />
          <Toggle label="Show token usage (when an LLM is used)" checked={dev.show_token_usage} onChange={(v) => upd("dev", { show_token_usage: v })} />
          <Toggle label="Show timing information" checked={dev.show_timing} onChange={(v) => upd("dev", { show_timing: v })} />
          <Toggle label="Detailed logging (node and attempt events)" checked={dev.detailed_logging} onChange={(v) => upd("dev", { detailed_logging: v })} />
          <Toggle label="Deterministic / mock mode" checked={a.deterministic_mode} onChange={(v) => { upd("agent", { deterministic_mode: v }); save("agent", { ...a, deterministic_mode: v }); }} />
        </div>
      </Section>
    </div>
  );
}
