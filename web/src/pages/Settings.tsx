import { useEffect, useState, type ReactNode } from "react";
import { Bot, Database, FlaskConical, Plus, Save, Trash2, Workflow, Wrench } from "lucide-react";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { sentence } from "../lib/format";
import { Button, Card, cx, inputCls, Label, Modal } from "../components/ui";

interface SettingsResp {
  settings: {
    agent: { mode: string; provider: string; model: string; temperature: number; maxSteps: number; maxToolCallsPerRun: number; retryLimit: number; toolTimeoutMs: number; runTimeoutMs: number; contextMessages: number };
    simulation: { enabled: boolean; failureType: string; probability: number; target: string; slowResponseMs: number; maxConsecutiveFailures: number };
    dev: { showTrace: boolean; showTokens: boolean; showTiming: boolean; detailedLogging: boolean };
    leave_policy: { weekendDays: number[]; excludeWeekends: boolean; excludePublicHolidays: boolean; maxConsecutiveDays: number; emergencyContactRequiredOverDays: number; approvalThresholdDays: number; types: Record<string, { label: string; requiresBalance: boolean; allowPastDays: number; alwaysRequiresApproval: boolean; attachmentRequiredOverDays: number | null; requiresEmergencyContact?: boolean; exemptFromThreshold?: boolean }> };
    holidays: Array<{ date: string; name: string }>;
    approvers: Record<string, string>;
  };
  model: { mode: string; label: string; reason?: string };
  failureTypes: string[];
  simulationTargets: string[];
}

const FAILURE_HELP: Record<string, string> = {
  timeout: "Backend does not answer in time (transient, retried).",
  unavailable: "Service returns 503 (transient, retried).",
  invalid_response: "Malformed payload (transient, retried).",
  permission_denied: "Backend returns 403 (not retried).",
  database_failure: "Write fails (transient, retried).",
  timeout_after_success: "Submission is stored but the reply times out; the retry must not duplicate it.",
  approval_unavailable: "Submission succeeds but the approval service is down.",
};

function Section({ icon, title, children, onSave, saving }: { icon: ReactNode; title: string; children: ReactNode; onSave?: () => void; saving?: boolean }) {
  return (
    <Card title={<span className="flex items-center gap-2">{icon}{title}</span>} action={onSave && <Button size="sm" variant="primary" loading={saving} onClick={onSave} icon={<Save className="size-3.5" />}>Save</Button>}>
      {children}
    </Card>
  );
}

function Num({ label, value, onChange, step = 1, min, max, suffix }: { label: string; value: number; onChange: (n: number) => void; step?: number; min?: number; max?: number; suffix?: string }) {
  const id = label.replace(/\W/g, "");
  return (
    <div>
      <Label htmlFor={id}>{label}{suffix && <span className="text-slate-400"> ({suffix})</span>}</Label>
      <input id={id} type="number" step={step} min={min} max={max} className={inputCls} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}

function Toggle({ label, checked, onChange, help }: { label: string; checked: boolean; onChange: (b: boolean) => void; help?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} className={cx("relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors", checked ? "bg-brand-600" : "bg-slate-300")}>
        <span className={cx("absolute left-0 top-0.5 size-4 rounded-full bg-white shadow transition-transform", checked ? "translate-x-4" : "translate-x-0.5")} />
      </button>
      <span>
        <span className="block text-sm text-slate-800">{label}</span>
        {help && <span className="block text-xs text-slate-500">{help}</span>}
      </span>
    </label>
  );
}

export function Settings() {
  const { toast, refresh, employees } = useSession();
  const [data, setData] = useState<SettingsResp | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const load = () => api<SettingsResp>("/admin/settings").then(setData).catch((e) => toast(e.message, "error"));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!data) return null;
  const s = data.settings;
  const upd = <K extends keyof SettingsResp["settings"]>(k: K, v: Partial<SettingsResp["settings"][K]> | SettingsResp["settings"][K]) =>
    setData((d) => d && { ...d, settings: { ...d.settings, [k]: Array.isArray(v) ? v : { ...d.settings[k], ...v } } });

  const save = async (group: keyof SettingsResp["settings"]) => {
    setSaving(group);
    try {
      const r = await api<{ model: SettingsResp["model"] }>(`/admin/settings/${group}`, { method: "PUT", body: s[group] });
      setData((d) => d && { ...d, model: r.model });
      toast(`${sentence(group)} settings saved`, "success");
      if (group === "agent") refresh();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setSaving(null);
    }
  };

  const reset = async () => {
    setConfirmReset(false);
    await api("/admin/reset-db", { body: {} });
    toast("Database reset and demo data reloaded", "success");
    await refresh();
    load();
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 md:p-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Settings</h1>
        <p className="mt-1 text-sm text-slate-500">Administrator controls for the development environment. Changes apply to the next message.</p>
      </div>

      <Section icon={<Bot className="size-4 text-brand-600" />} title="Agent" onSave={() => save("agent")} saving={saving === "agent"}>
        <div className={cx("mb-4 rounded-lg px-3 py-2 text-sm", data.model.mode === "demo" ? "bg-amber-50 text-amber-900" : "bg-emerald-50 text-emerald-900")}>
          Active model: <b>{data.model.label}</b>{data.model.reason ? ` · ${data.model.reason}` : ""}
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Label htmlFor="mode">Mode</Label>
            <select id="mode" className={inputCls} value={s.agent.mode} onChange={(e) => upd("agent", { mode: e.target.value })}>
              <option value="auto">Auto (LLM if API key present)</option>
              <option value="llm">LLM only</option>
              <option value="demo">Deterministic demo</option>
            </select>
          </div>
          <div><Label htmlFor="prov">Model provider</Label><input id="prov" className={inputCls} value={s.agent.provider} onChange={(e) => upd("agent", { provider: e.target.value })} /></div>
          <div><Label htmlFor="mdl">Model name</Label><input id="mdl" className={inputCls} value={s.agent.model} onChange={(e) => upd("agent", { model: e.target.value })} /></div>
          <Num label="Temperature" value={s.agent.temperature} step={0.1} min={0} max={2} onChange={(n) => upd("agent", { temperature: n })} />
          <Num label="Max agent steps per message" value={s.agent.maxSteps} min={1} max={30} onChange={(n) => upd("agent", { maxSteps: n })} />
          <Num label="Max tool calls per message" value={s.agent.maxToolCallsPerRun} min={1} max={60} onChange={(n) => upd("agent", { maxToolCallsPerRun: n })} />
          <Num label="Retry limit" value={s.agent.retryLimit} min={0} max={5} onChange={(n) => upd("agent", { retryLimit: n })} />
          <Num label="Tool timeout" suffix="ms" value={s.agent.toolTimeoutMs} step={500} onChange={(n) => upd("agent", { toolTimeoutMs: n })} />
          <Num label="Run timeout" suffix="ms" value={s.agent.runTimeoutMs} step={1000} onChange={(n) => upd("agent", { runTimeoutMs: n })} />
          <Num label="Context window" suffix="messages" value={s.agent.contextMessages} min={4} max={200} onChange={(n) => upd("agent", { contextMessages: n })} />
        </div>
        <p className="mt-3 text-xs text-slate-500">API keys are read from environment variables only (for example ANTHROPIC_API_KEY). Provider and model must be supported by @mariozechner/pi-ai.</p>
      </Section>

      <Section icon={<Workflow className="size-4 text-brand-600" />} title="Workflow and leave policy" onSave={async () => { await save("leave_policy"); await save("holidays"); await save("approvers"); }} saving={saving === "leave_policy" || saving === "holidays"}>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Num label="Manager approval above" suffix="working days" value={s.leave_policy.approvalThresholdDays} onChange={(n) => upd("leave_policy", { approvalThresholdDays: n })} />
          <Num label="Emergency contact above" suffix="days" value={s.leave_policy.emergencyContactRequiredOverDays} onChange={(n) => upd("leave_policy", { emergencyContactRequiredOverDays: n })} />
          <Num label="Max consecutive days" value={s.leave_policy.maxConsecutiveDays} onChange={(n) => upd("leave_policy", { maxConsecutiveDays: n })} />
          <div className="space-y-2 pt-1">
            <Toggle label="Exclude weekends" checked={s.leave_policy.excludeWeekends} onChange={(b) => upd("leave_policy", { excludeWeekends: b })} />
            <Toggle label="Exclude public holidays" checked={s.leave_policy.excludePublicHolidays} onChange={(b) => upd("leave_policy", { excludePublicHolidays: b })} />
          </div>
        </div>
        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-slate-500"><th className="py-2 pr-3 font-medium">Leave type</th><th className="px-3 font-medium">Uses balance</th><th className="px-3 font-medium">Always needs approval</th><th className="px-3 font-medium">Backdate up to (days)</th><th className="px-3 font-medium">Attachment above (days)</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {Object.entries(s.leave_policy.types).map(([k, t]) => {
                const setType = (patch: Partial<typeof t>) => upd("leave_policy", { types: { ...s.leave_policy.types, [k]: { ...t, ...patch } } });
                return (
                  <tr key={k}>
                    <td className="py-2 pr-3 text-slate-800">{t.label}</td>
                    <td className="px-3"><input type="checkbox" checked={t.requiresBalance} onChange={(e) => setType({ requiresBalance: e.target.checked })} aria-label={`${t.label} uses balance`} /></td>
                    <td className="px-3"><input type="checkbox" checked={t.alwaysRequiresApproval} onChange={(e) => setType({ alwaysRequiresApproval: e.target.checked })} aria-label={`${t.label} needs approval`} /></td>
                    <td className="px-3"><input type="number" min={0} className={cx(inputCls, "w-24")} value={t.allowPastDays} onChange={(e) => setType({ allowPastDays: Number(e.target.value) })} aria-label={`${t.label} backdate days`} /></td>
                    <td className="px-3"><input type="number" min={0} className={cx(inputCls, "w-24")} placeholder="never" value={t.attachmentRequiredOverDays ?? ""} onChange={(e) => setType({ attachmentRequiredOverDays: e.target.value === "" ? null : Number(e.target.value) })} aria-label={`${t.label} attachment threshold`} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Public holiday calendar</h3>
            <ul className="space-y-1.5">
              {s.holidays.map((h, i) => (
                <li key={i} className="flex gap-2">
                  <input type="date" className={cx(inputCls, "w-40")} value={h.date} onChange={(e) => upd("holidays", s.holidays.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))} aria-label="Holiday date" />
                  <input className={inputCls} value={h.name} onChange={(e) => upd("holidays", s.holidays.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} aria-label="Holiday name" />
                  <Button size="sm" variant="ghost" onClick={() => upd("holidays", s.holidays.filter((_, j) => j !== i))} aria-label="Remove holiday" icon={<Trash2 className="size-3.5" />} />
                </li>
              ))}
            </ul>
            <Button size="sm" className="mt-2" onClick={() => upd("holidays", [...s.holidays, { date: new Date().toISOString().slice(0, 10), name: "New holiday" }])} icon={<Plus className="size-3.5" />}>Add holiday</Button>
          </div>
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Role approvers</h3>
            <div className="space-y-2">
              {Object.entries(s.approvers).map(([role, id]) => (
                <div key={role} className="grid grid-cols-[8rem_1fr] items-center gap-2">
                  <span className="text-sm text-slate-700">{sentence(role)}</span>
                  <select className={inputCls} value={id} onChange={(e) => upd("approvers", { [role]: e.target.value })} aria-label={`${role} approver`}>
                    {employees.filter((e) => e.role !== "employee").map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                </div>
              ))}
              <p className="text-xs text-slate-500">"Manager" approvals always go to the employee's own manager. Form fields and conditional rules are edited in Form Templates.</p>
            </div>
          </div>
        </div>
      </Section>

      <Section icon={<FlaskConical className="size-4 text-brand-600" />} title="Backend failure simulation" onSave={() => save("simulation")} saving={saving === "simulation"}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-4">
            <Toggle label="Enable simulated failures" checked={s.simulation.enabled} onChange={(b) => upd("simulation", { enabled: b })} help="Failures are injected inside the mock backend services, so the harness's retries, idempotency and recovery run for real." />
            <div>
              <Label htmlFor="ft">Failure type</Label>
              <select id="ft" className={inputCls} value={s.simulation.failureType} onChange={(e) => upd("simulation", { failureType: e.target.value })}>
                {data.failureTypes.map((f) => <option key={f} value={f}>{sentence(f)}</option>)}
              </select>
              <p className="mt-1 text-xs text-slate-500">{FAILURE_HELP[s.simulation.failureType]}</p>
            </div>
            <div>
              <Label htmlFor="tg">Affected service</Label>
              <select id="tg" className={inputCls} value={s.simulation.target} onChange={(e) => upd("simulation", { target: e.target.value })}>
                {data.simulationTargets.map((f) => <option key={f} value={f}>{sentence(f)}</option>)}
              </select>
            </div>
          </div>
          <div className="space-y-4">
            <div>
              <Label htmlFor="prob">Failure probability: {Math.round(s.simulation.probability * 100)}%</Label>
              <input id="prob" type="range" min={0} max={1} step={0.05} value={s.simulation.probability} onChange={(e) => upd("simulation", { probability: Number(e.target.value) })} className="w-full accent-brand-600" />
            </div>
            <Num label="Consecutive failures before one success" suffix="0 = always fail" value={s.simulation.maxConsecutiveFailures} min={0} max={20} onChange={(n) => upd("simulation", { maxConsecutiveFailures: n })} />
            <Num label="Slow responses" suffix="ms delay" value={s.simulation.slowResponseMs} step={250} min={0} onChange={(n) => upd("simulation", { slowResponseMs: n })} />
          </div>
        </div>
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section icon={<Wrench className="size-4 text-brand-600" />} title="Development mode" onSave={() => save("dev")} saving={saving === "dev"}>
          <div className="space-y-3">
            <Toggle label="Deterministic demo model" checked={s.agent.mode === "demo"} onChange={async (b) => { upd("agent", { mode: b ? "demo" : "auto" }); await api("/admin/settings/agent", { method: "PUT", body: { mode: b ? "demo" : "auto" } }); refresh(); }} help="Saved immediately. Same as Agent → Mode." />
            <Toggle label="Show execution trace in chat" checked={s.dev.showTrace} onChange={(b) => upd("dev", { showTrace: b })} />
            <Toggle label="Show token usage" checked={s.dev.showTokens} onChange={(b) => upd("dev", { showTokens: b })} />
            <Toggle label="Show timing information" checked={s.dev.showTiming} onChange={(b) => upd("dev", { showTiming: b })} />
            <Toggle label="Detailed logging (store redacted tool inputs and outputs)" checked={s.dev.detailedLogging} onChange={(b) => upd("dev", { detailedLogging: b })} />
          </div>
        </Section>
        <Section icon={<Database className="size-4 text-brand-600" />} title="Data">
          <p className="text-sm text-slate-600">Reset the local SQLite database: removes every conversation, application, approval and log, then reloads the seven demo employees, balances, form templates, policies and sample applications.</p>
          <Button className="mt-4" variant="danger" onClick={() => setConfirmReset(true)} icon={<Trash2 className="size-4" />}>Reset database and load demo data</Button>
        </Section>
      </div>

      <Modal open={confirmReset} onClose={() => setConfirmReset(false)} title="Reset the database?" footer={<><Button variant="ghost" onClick={() => setConfirmReset(false)}>Keep data</Button><Button variant="danger" onClick={reset}>Reset everything</Button></>}>
        <p className="text-sm text-slate-600">All conversations, applications, approvals and logs will be deleted and the demo data reloaded. This can't be undone.</p>
      </Modal>
    </div>
  );
}
