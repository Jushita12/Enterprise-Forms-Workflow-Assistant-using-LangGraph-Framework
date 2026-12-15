import { useState } from "react";
import { AlertTriangle, Check, CheckCircle2, CircleDashed, Info, Paperclip, Pencil, RotateCcw, Save, Send, ShieldCheck, Trash2, UserCheck, X } from "lucide-react";
import { api, fileToBase64 } from "../lib/api";
import { fmtDate } from "../lib/format";
import { Button, cx, inputCls, StatusBadge } from "./ui";

export interface FieldView {
  key: string;
  label: string;
  type: string;
  value: any;
  display: string;
  required: boolean;
  missing: boolean;
  readOnly: boolean;
  computed: boolean;
  options?: Array<{ value: string; label: string }>;
  errors: string[];
  source: string | null;
  help?: string;
}
export interface WorkflowView {
  workflowId: string;
  conversationId: string | null;
  formId: string;
  formName: string;
  stage: string;
  status: string;
  reference: string | null;
  applicationId: string | null;
  fields: FieldView[];
  missingFields: string[];
  pendingField: string | null;
  nextQuestion: string | null;
  validationErrors: Array<{ field?: string; code: string; message: string }>;
  warnings: Array<{ field?: string; code: string; message: string }>;
  approval: { required: boolean; requested: boolean; requestError?: string | null; steps: Array<{ approverName: string; approverRole: string; reason: string }> };
  policyInfo: any;
  confirmation: { status: string; fingerprint: string | null };
  submission: { status: string; attempts: number; lastError?: string | null; retryable?: boolean };
  canConfirm: boolean;
}

const STEPS = [
  { id: "collect", label: "Collect" },
  { id: "validate", label: "Validate" },
  { id: "confirm", label: "Confirm" },
  { id: "submit", label: "Submit" },
  { id: "approval", label: "Approval" },
  { id: "done", label: "Done" },
];
function stepIndex(stage: string, approvalRequired: boolean): number {
  switch (stage) {
    case "intent_detection":
    case "employee_retrieval":
    case "form_collection": return 0;
    case "validation": return 1;
    case "awaiting_confirmation": return 2;
    case "submitting":
    case "failed": return 3;
    case "pending_approval":
    case "info_requested": return 4;
    default: return approvalRequired ? 5 : 5;
  }
}

export function StageStepper({ stage, approvalRequired }: { stage: string; approvalRequired: boolean }) {
  const idx = stepIndex(stage, approvalRequired);
  const failed = stage === "failed" || stage === "rejected";
  return (
    <ol className="flex items-center gap-1" aria-label="Workflow progress">
      {STEPS.filter((s) => approvalRequired || s.id !== "approval").map((s, i, arr) => {
        const real = STEPS.indexOf(s);
        const done = real < idx || stage === "completed";
        const current = real === idx && stage !== "completed";
        return (
          <li key={s.id} className="flex flex-1 items-center gap-1">
            <div className="flex flex-col items-center gap-1">
              <span className={cx("grid size-5 place-items-center rounded-full text-[10px] font-semibold", done ? "bg-brand-600 text-white" : current ? (failed ? "bg-red-100 text-red-700 ring-2 ring-red-300" : "bg-brand-100 text-brand-700 ring-2 ring-brand-300") : "bg-slate-100 text-slate-400")}>
                {done ? <Check className="size-3" /> : i + 1}
              </span>
              <span className={cx("text-[10px]", current ? "font-medium text-slate-800" : "text-slate-400")}>{s.label}</span>
            </div>
            {i < arr.length - 1 && <span className={cx("mb-4 h-px flex-1", done ? "bg-brand-300" : "bg-slate-200")} />}
          </li>
        );
      })}
    </ol>
  );
}

function FieldEditor({ field, onSave, onCancel }: { field: FieldView; onSave: (v: unknown) => Promise<void>; onCancel: () => void }) {
  const [value, setValue] = useState<any>(field.type === "file" ? null : field.value ?? "");
  const [busy, setBusy] = useState(false);
  const save = async (v = value) => {
    setBusy(true);
    try {
      await onSave(v);
    } finally {
      setBusy(false);
    }
  };
  const common = { className: inputCls, autoFocus: true, "aria-label": field.label };
  let input;
  switch (field.type) {
    case "longtext": input = <textarea rows={3} value={value} onChange={(e) => setValue(e.target.value)} {...common} />; break;
    case "number": input = <input type="number" value={value} onChange={(e) => setValue(e.target.value)} {...common} />; break;
    case "date": input = <input type="date" value={value} onChange={(e) => setValue(e.target.value)} {...common} />; break;
    case "dropdown": input = (
      <select value={value} onChange={(e) => setValue(e.target.value)} {...common}>
        <option value="">Select…</option>
        {field.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    ); break;
    case "checkbox": input = (
      <select value={String(value)} onChange={(e) => setValue(e.target.value === "true")} {...common}>
        <option value="true">Yes</option><option value="false">No</option>
      </select>
    ); break;
    case "file": input = (
      <input type="file" className="text-sm" accept=".pdf,.png,.jpg,.jpeg,.txt,.doc,.docx" aria-label={field.label}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          setBusy(true);
          try {
            const a = await api<{ id: string }>("/attachments", { body: { filename: f.name, mimeType: f.type || "application/octet-stream", data: await fileToBase64(f) } });
            await onSave(a.id);
          } finally {
            setBusy(false);
          }
        }} />
    ); break;
    default: input = <input type="text" value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} {...common} />;
  }
  return (
    <div className="mt-1.5 space-y-2">
      {input}
      <div className="flex gap-2">
        {field.type !== "file" && <Button size="sm" variant="primary" loading={busy} onClick={() => save()} icon={<Check className="size-3.5" />}>Save</Button>}
        <Button size="sm" variant="ghost" onClick={onCancel} icon={<X className="size-3.5" />}>Cancel</Button>
      </div>
    </div>
  );
}

export function FormPreview({
  wf, busy, onEdit, onConfirm, onAction,
}: {
  wf: WorkflowView;
  busy: string | null;
  onEdit: (key: string, value: unknown) => Promise<void>;
  onConfirm: () => void;
  onAction: (a: "save_draft" | "cancel" | "request_approval") => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const editable = ["form_collection", "validation", "awaiting_confirmation", "failed", "intent_detection", "employee_retrieval"].includes(wf.stage);
  const submitted = ["pending_approval", "info_requested", "completed", "rejected"].includes(wf.stage);
  const bal = wf.policyInfo?.balance;
  const calc = wf.policyInfo?.calculation;
  const general = wf.validationErrors.filter((e) => !e.field || !wf.fields.some((f) => f.key === e.field));

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-slate-200 px-5 py-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Application preview</p>
            <h2 className="truncate text-base font-semibold text-slate-900">{wf.formName}</h2>
            {wf.reference && <p className="font-mono text-xs text-slate-500">{wf.reference}</p>}
          </div>
          <StatusBadge status={wf.stage === "awaiting_confirmation" ? "awaiting_confirmation" : wf.stage === "pending_approval" ? "pending_approval" : wf.stage === "completed" ? "completed" : wf.stage === "form_collection" ? "draft" : wf.stage} label={wf.stage === "form_collection" ? "Collecting details" : undefined} />
        </div>
        <div className="mt-4"><StageStepper stage={wf.stage} approvalRequired={wf.approval.required} /></div>
      </div>

      <div className="scroll-thin flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {wf.submission.status === "failed" && wf.stage === "failed" && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            <p className="flex items-center gap-1.5 font-medium"><AlertTriangle className="size-4" /> Submission failed</p>
            <p className="mt-1 text-xs">{wf.submission.lastError}</p>
            <p className="mt-1 text-xs text-red-700">Your form is saved. Retrying is safe: duplicates are prevented automatically.</p>
          </div>
        )}
        {general.map((e, i) => (
          <div key={i} className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">{e.message}</div>
        ))}

        <dl className="space-y-0.5">
          {wf.fields.map((f) => (
            <div key={f.key} className={cx("group rounded-lg px-2.5 py-2", f.errors.length ? "bg-red-50/60" : f.key === wf.pendingField && editable ? "bg-brand-50/60" : "hover:bg-slate-50")}>
              <div className="flex items-start justify-between gap-2">
                <dt className="text-xs text-slate-500">
                  {f.label}
                  {f.required && <span className="text-red-500"> *</span>}
                  {f.computed && <span className="ml-1 text-[10px] text-slate-400">(calculated)</span>}
                </dt>
                {editable && !f.readOnly && editing !== f.key && (
                  <button onClick={() => setEditing(f.key)} className="rounded p-0.5 text-slate-400 opacity-60 hover:bg-white hover:text-brand-600 group-hover:opacity-100" aria-label={`Edit ${f.label}`}>
                    <Pencil className="size-3.5" />
                  </button>
                )}
              </div>
              {editing === f.key ? (
                <FieldEditor field={f} onCancel={() => setEditing(null)} onSave={async (v) => { await onEdit(f.key, v); setEditing(null); }} />
              ) : (
                <dd className={cx("mt-0.5 text-sm", f.missing ? "italic text-slate-400" : "text-slate-900")}>
                  {f.missing ? (f.key === wf.pendingField ? "Waiting for your answer…" : "Not provided yet") : f.type === "date" && f.value ? fmtDate(f.value) : f.type === "file" && f.value ? <span className="inline-flex items-center gap-1"><Paperclip className="size-3.5" />{f.display}</span> : f.display || <span className="text-slate-400">—</span>}
                </dd>
              )}
              {f.errors.map((e, i) => <p key={i} className="mt-1 text-xs text-red-700">{e}</p>)}
            </div>
          ))}
        </dl>

        {(bal || calc) && editable && wf.formId === "leave_application" && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs text-slate-600">
            <p className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-700"><Info className="size-3.5" /> Policy check</p>
            {calc && <p>{calc.workingDays} working day{calc.workingDays === 1 ? "" : "s"} across {calc.calendarDays} calendar day{calc.calendarDays === 1 ? "" : "s"}{calc.excludedHolidays?.length ? `; ${calc.excludedHolidays.length} public holiday(s) excluded` : ""}.</p>}
            {bal && <p>Balance: {bal.available} available ({bal.entitled} entitled, {bal.used} used, {bal.pending} pending).</p>}
          </div>
        )}
        {wf.warnings.map((w, i) => (
          <div key={i} className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"><AlertTriangle className="size-4 shrink-0" />{w.message}</div>
        ))}

        <div className={cx("rounded-lg border p-3 text-xs", wf.approval.required ? "border-violet-200 bg-violet-50/70 text-violet-900" : "border-emerald-200 bg-emerald-50/70 text-emerald-900")}>
          <p className="flex items-center gap-1.5 font-medium">{wf.approval.required ? <UserCheck className="size-3.5" /> : <ShieldCheck className="size-3.5" />}{wf.approval.required ? "Approval required" : "No approval required"}</p>
          {wf.approval.steps.map((s, i) => (
            <p key={i} className="mt-1">{i + 1}. {s.approverName} ({s.approverRole.replace("_", " ")}): {s.reason}</p>
          ))}
          {wf.approval.requestError && <p className="mt-1 text-red-700">Approval request failed: {wf.approval.requestError}</p>}
        </div>

        {submitted && (
          <div className="rounded-lg border border-slate-200 p-3 text-sm">
            <p className="flex items-center gap-1.5 font-medium text-slate-800">
              {wf.stage === "completed" ? <CheckCircle2 className="size-4 text-emerald-600" /> : <CircleDashed className="size-4 text-violet-600" />}
              {wf.stage === "completed" ? "Completed" : wf.stage === "rejected" ? "Rejected" : wf.stage === "info_requested" ? "More information requested" : "Waiting for approval"}
            </p>
            <a href="#/applications" className="mt-1 inline-block text-xs font-medium text-brand-600 hover:underline">View in My Applications</a>
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-slate-200 bg-slate-50/60 px-5 py-4">
        {wf.stage === "failed" ? (
          <Button variant="primary" className="w-full" loading={busy === "confirm"} onClick={onConfirm} icon={<RotateCcw className="size-4" />}>Retry submission</Button>
        ) : editable ? (
          <>
            <Button variant="primary" className="w-full" disabled={!wf.canConfirm} loading={busy === "confirm"} onClick={onConfirm} icon={<Send className="size-4" />}>
              Confirm & submit
            </Button>
            {!wf.canConfirm && <p className="text-center text-[11px] text-slate-500">{wf.missingFields.length ? `${wf.missingFields.length} required field${wf.missingFields.length === 1 ? "" : "s"} still needed` : "Fix the highlighted issues to continue"}</p>}
            <div className="flex gap-2">
              <Button className="flex-1" size="sm" loading={busy === "save_draft"} onClick={() => onAction("save_draft")} icon={<Save className="size-3.5" />}>Save draft</Button>
              <Button className="flex-1" size="sm" variant="danger" loading={busy === "cancel"} onClick={() => onAction("cancel")} icon={<Trash2 className="size-3.5" />}>Cancel</Button>
            </div>
          </>
        ) : wf.stage === "pending_approval" && !wf.approval.requested ? (
          <Button variant="primary" className="w-full" loading={busy === "request_approval"} onClick={() => onAction("request_approval")} icon={<RotateCcw className="size-4" />}>Resend approval request</Button>
        ) : (
          <p className="text-center text-xs text-slate-500">This application can no longer be edited here.</p>
        )}
      </div>
    </div>
  );
}
