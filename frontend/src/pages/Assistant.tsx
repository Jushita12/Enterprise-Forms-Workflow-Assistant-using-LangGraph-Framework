import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle, Bot, Check, CheckCircle2, Eraser, FileText, Loader2, MessageSquarePlus, Paperclip, Pencil, Save,
  Send, Sparkles, Trash2, User, X,
} from "lucide-react";
import { useApp } from "../App";
import { api, ChatMessage, ConvState, newClientId, PreviewRow, TurnResult } from "../lib/api";
import { cx, fmtDate, Markdown, Spinner, StatusBadge } from "../lib/ui";

interface ConvSummary { id: string; title: string; updated_at: string }

const STARTERS = [
  "I want to apply for annual leave next Monday and Tuesday.",
  "I need to submit a business expense claim.",
  "I want to request access to a company system.",
  "Can you check my remaining leave balance?",
  "I started a leave application yesterday. Can I continue it?",
  "Show my applications",
];

const STAGE_LABEL: Record<string, string> = {
  idle: "No active form", collecting: "Collecting details", awaiting_confirmation: "Awaiting confirmation",
  confirmed: "Submitting", failed_submission: "Submission failed", submitted: "Submitted",
  pending_approval: "Pending approval", cancelled: "Cancelled",
};

export default function Assistant() {
  const { params, navigate, me } = useApp();
  const [convs, setConvs] = useState<ConvSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [state, setState] = useState<ConvState | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [loadingConv, setLoadingConv] = useState(false);
  const [attachment, setAttachment] = useState<{ id: string; name: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const bootRef = useRef(false);

  const loadConvs = useCallback(() => api.get<ConvSummary[]>("/api/conversations").then(setConvs), []);

  const openConv = useCallback(async (id: string) => {
    setLoadingConv(true);
    setActiveId(id);
    setError(null);
    try {
      const c = await api.get<{ messages: ChatMessage[]; state: ConvState }>(`/api/conversations/${id}`);
      setMessages(c.messages);
      setState(c.state);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoadingConv(false);
    }
  }, []);

  const newConv = useCallback(async () => {
    const c = await api.post<ConvSummary>("/api/conversations");
    setConvs((cs) => [c, ...cs]);
    setActiveId(c.id);
    setMessages([]);
    setState(null);
    return c.id;
  }, []);

  const runTurn = useCallback(async (convId: string, kind: "message" | "action", body: any, userText: string) => {
    setSending(true);
    setError(null);
    const temp: ChatMessage = { id: "tmp" + Date.now(), role: "user", content: userText, meta: {}, created_at: new Date().toISOString() };
    setMessages((m) => [...m, temp]);
    try {
      const path = kind === "message" ? "messages" : "actions";
      const r = await api.post<TurnResult>(`/api/conversations/${convId}/${path}`, { ...body, client_id: newClientId() });
      setMessages((m) => [...m, r.message]);
      setState(r.state);
      loadConvs();
    } catch (e: any) {
      setError(e.message || "Request failed");
      setMessages((m) => [...m, { id: "err" + Date.now(), role: "system", content: `Error: ${e.message}`, meta: {}, created_at: new Date().toISOString() }]);
    } finally {
      setSending(false);
    }
  }, [loadConvs]);

  // boot: handle ?c=, ?new=1&prompt=, ?new=1&form=
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    (async () => {
      const list = await api.get<ConvSummary[]>("/api/conversations");
      setConvs(list);
      const c = params.get("c");
      const prompt = params.get("prompt");
      const form = params.get("form");
      if (c) return openConv(c);
      if (params.get("new")) {
        const id = await newConv();
        window.history.replaceState(null, "", `#/assistant?c=${id}`);
        if (prompt) runTurn(id, "message", { text: prompt }, prompt);
        else if (form) runTurn(id, "action", { action: "start_form", form_id: form }, `Start form: ${form.replace(/_/g, " ")}`);
        return;
      }
      if (list.length) openConv(list[0].id);
    })();
  }, [params, openConv, newConv, runTurn]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, sending]);

  // poll for approval notifications while something is pending
  useEffect(() => {
    if (!activeId || state?.stage !== "pending_approval") return;
    const t = setInterval(() => api.get<{ messages: ChatMessage[] }>(`/api/conversations/${activeId}`).then((c) => {
      setMessages((m) => (c.messages.length > m.length ? c.messages : m));
    }).catch(() => {}), 8000);
    return () => clearInterval(t);
  }, [activeId, state?.stage]);

  const send = async (text?: string) => {
    const t = (text ?? input).trim();
    if ((!t && !attachment) || sending) return;
    const id = activeId || (await newConv());
    setInput("");
    const att = attachment;
    setAttachment(null);
    runTurn(id, "message", { text: t, attachment_id: att?.id }, t + (att ? `\n📎 ${att.name}` : ""));
  };

  const action = async (a: string, extra: any = {}, label?: string) => {
    if (!activeId || sending) return;
    runTurn(activeId, "action", { action: a, ...extra }, label || a);
  };

  const upload = async (f: File) => {
    setUploading(true);
    try {
      const r = await api.upload<{ id: string; name: string }>("/api/attachments", f);
      setAttachment(r);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setUploading(false);
    }
  };

  const clearConv = async () => {
    if (!activeId || !confirm("Clear this conversation? Messages and in-progress form state will be removed (saved drafts stay in My Applications).")) return;
    await api.post(`/api/conversations/${activeId}/clear`);
    setMessages([]);
    setState(null);
    loadConvs();
  };

  const archiveConv = async (id: string) => {
    await api.del(`/api/conversations/${id}`);
    if (id === activeId) { setActiveId(null); setMessages([]); setState(null); }
    loadConvs();
  };

  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const suggestions: string[] = lastAssistant?.meta?.suggestions || [];

  const onSuggestion = (s: string) => {
    if (s === "Submit" || s === "Retry") return action("confirm", {}, "Confirm and submit");
    if (s === "Save as draft") return action("save_draft", {}, "Save as draft");
    if (s === "Cancel") return action("cancel", {}, "Cancel");
    if (s === "View my applications") return navigate("applications");
    if (s.startsWith("Use my profile phone")) return send(me?.phone || s);
    send(s);
  };

  return (
    <div className="flex h-[calc(100vh-89px)]">
      {/* conversation list */}
      <div className="hidden w-64 flex-none flex-col border-r border-slate-200 bg-white lg:flex">
        <div className="p-3">
          <button className="btn-primary w-full" onClick={() => { newConv(); window.history.replaceState(null, "", "#/assistant"); }}>
            <MessageSquarePlus className="h-4 w-4" /> New conversation
          </button>
        </div>
        <p className="px-4 pb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Conversation history</p>
        <ul className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
          {convs.map((c) => (
            <li key={c.id} className="group relative">
              <button onClick={() => openConv(c.id)}
                className={cx("w-full rounded-lg px-3 py-2 pr-8 text-left text-sm", c.id === activeId ? "bg-brand-50 text-brand-700" : "text-slate-600 hover:bg-slate-100")}>
                <span className="block truncate font-medium">{c.title}</span>
                <span className="block text-xs text-slate-400">{fmtDate(c.updated_at, true)}</span>
              </button>
              <button className="absolute right-1.5 top-2 hidden rounded p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-600 group-hover:block"
                onClick={() => archiveConv(c.id)} aria-label="Remove conversation"><Trash2 className="h-3.5 w-3.5" /></button>
            </li>
          ))}
          {convs.length === 0 && <li className="px-3 py-2 text-sm text-slate-400">No conversations yet</li>}
        </ul>
      </div>

      {/* chat */}
      <div className="flex min-w-0 flex-1 flex-col bg-slate-50">
        <div className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Bot className="h-5 w-5 text-brand-600" />
            <p className="text-sm font-semibold text-slate-900">Forms Assistant</p>
            {state && state.stage !== "idle" && <span className="text-xs text-slate-500">· {state.form_name || ""} {STAGE_LABEL[state.stage] ? `· ${STAGE_LABEL[state.stage]}` : ""}</span>}
          </div>
          <div className="flex gap-1">
            <button className="btn-ghost text-xs lg:hidden" onClick={() => newConv()}><MessageSquarePlus className="h-4 w-4" />New</button>
            <button className="btn-ghost text-xs" onClick={clearConv} disabled={!activeId || messages.length === 0}><Eraser className="h-4 w-4" />Clear conversation</button>
          </div>
        </div>

        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-5" aria-live="polite">
          {loadingConv && <div className="flex justify-center py-10"><Spinner className="h-6 w-6" /></div>}
          {!loadingConv && messages.length === 0 && (
            <div className="mx-auto max-w-xl pt-8 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-brand-600 text-white"><Sparkles className="h-6 w-6" /></div>
              <h2 className="text-lg font-semibold text-slate-900">How can I help today?</h2>
              <p className="mt-1 text-sm text-slate-500">Describe what you need in your own words. I'll pick the right form, ask for anything missing, and show you a preview before anything is submitted.</p>
              <div className="mt-5 grid gap-2 sm:grid-cols-2">
                {STARTERS.map((s) => (
                  <button key={s} className="card px-3 py-2.5 text-left text-sm text-slate-700 hover:border-brand-300 hover:bg-brand-50" onClick={() => send(s)}>{s}</button>
                ))}
              </div>
            </div>
          )}
          <div className="mx-auto max-w-3xl space-y-4">
            {messages.map((m) => <Bubble key={m.id} m={m} onOpenApp={() => navigate("applications")} />)}
            {sending && (
              <div className="flex items-center gap-2 text-sm text-slate-500">
                <div className="flex h-7 w-7 items-center justify-center rounded-full bg-brand-600 text-white"><Bot className="h-4 w-4" /></div>
                <span className="dot-typing rounded-xl bg-white px-3 py-2 shadow-card"><span>●</span><span>●</span><span>●</span></span>
                <span className="text-xs">Assistant is working…</span>
              </div>
            )}
            {!sending && suggestions.length > 0 && (
              <div className="flex flex-wrap gap-2 pl-9">
                {suggestions.filter(Boolean).map((s) => (
                  <button key={s} onClick={() => onSuggestion(s)}
                    className="rounded-full border border-brand-200 bg-white px-3 py-1 text-xs font-medium text-brand-700 hover:bg-brand-50">{s}</button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="border-t border-slate-200 bg-white p-3">
          {error && <p className="mb-2 flex items-center gap-1 text-xs text-red-600"><AlertTriangle className="h-3.5 w-3.5" />{error}</p>}
          {attachment && (
            <div className="mb-2 inline-flex items-center gap-2 rounded-lg bg-slate-100 px-2.5 py-1 text-xs text-slate-700">
              <Paperclip className="h-3.5 w-3.5" />{attachment.name}
              <button onClick={() => setAttachment(null)} aria-label="Remove attachment"><X className="h-3.5 w-3.5" /></button>
            </div>
          )}
          <form className="mx-auto flex max-w-3xl items-end gap-2" onSubmit={(e) => { e.preventDefault(); send(); }}>
            <input ref={fileRef} type="file" className="hidden" accept=".pdf,.png,.jpg,.jpeg,.doc,.docx,.xlsx,.txt,.csv"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
            <button type="button" className="btn-secondary h-10 px-2.5" onClick={() => fileRef.current?.click()} aria-label="Attach file" disabled={uploading}>
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Paperclip className="h-4 w-4" />}
            </button>
            <textarea className="input max-h-40 min-h-[40px] flex-1 resize-none" rows={1} value={input} placeholder="Type your request…  (Enter to send, Shift+Enter for a new line)"
              onChange={(e) => setInput(e.target.value)} aria-label="Message"
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
            <button type="submit" className="btn-primary h-10" disabled={sending || (!input.trim() && !attachment)} aria-label="Send">
              <Send className="h-4 w-4" />
            </button>
          </form>
        </div>
      </div>

      {/* form preview panel */}
      <FormPanel state={state} disabled={sending} onAction={action} />
    </div>
  );
}

function Bubble({ m, onOpenApp }: { m: ChatMessage; onOpenApp: () => void }) {
  const [showTrace, setShowTrace] = useState(false);
  const dev = useApp().meta?.dev || {};
  if (m.role === "system") {
    return <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{m.content}</div>;
  }
  const isUser = m.role === "user";
  const meta = m.meta || {};
  return (
    <div className={cx("flex gap-2", isUser && "flex-row-reverse")}>
      <div className={cx("flex h-7 w-7 flex-none items-center justify-center rounded-full", isUser ? "bg-slate-200 text-slate-600" : "bg-brand-600 text-white")}>
        {isUser ? <User className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
      </div>
      <div className={cx("max-w-[85%] space-y-2", isUser && "items-end")}>
        <div className={cx("rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
          isUser ? "bg-brand-600 text-white" : meta.notification ? "border border-violet-200 bg-violet-50 text-slate-800" : "bg-white text-slate-800 shadow-card")}>
          {meta.notification && <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-violet-600">Approval update</p>}
          {isUser ? <p className="whitespace-pre-wrap">{m.content}</p> : <Markdown text={m.content} />}
        </div>
        {(meta.cards || []).map((c: any, i: number) => <Card key={i} c={c} onOpenApp={onOpenApp} />)}
        {!isUser && meta.trace && (dev.show_trace !== false || dev.show_timing !== false) && (
          <div className="text-[11px] text-slate-400">
            <button className="hover:text-slate-600" onClick={() => dev.show_trace !== false && setShowTrace(!showTrace)}>
              {meta.trace.length} nodes · {meta.tool_calls} tool calls{meta.retries ? ` · ${meta.retries} retries` : ""}
              {dev.show_timing !== false ? ` · ${Math.round(meta.duration_ms)} ms` : ""}
              {dev.show_token_usage !== false && meta.tokens?.total_tokens ? ` · ${meta.tokens.total_tokens} tokens` : ""} {dev.show_trace !== false ? (showTrace ? "▴" : "▾") : ""}
            </button>
            {showTrace && <p className="mt-1 rounded-lg bg-white px-2 py-1.5 font-mono text-[10px] text-slate-500 shadow-card">{meta.trace.join(" → ")}</p>}
          </div>
        )}
      </div>
    </div>
  );
}

function Card({ c, onOpenApp }: { c: any; onOpenApp: () => void }) {
  if (c.type === "leave_balance") {
    return (
      <div className="card overflow-hidden">
        <table className="w-full text-sm">
          <thead><tr><th className="th">Leave type</th><th className="th text-right">Entitlement</th><th className="th text-right">Used / booked</th><th className="th text-right">Available</th></tr></thead>
          <tbody>
            {Object.entries(c.balances).map(([k, b]: any) => (
              <tr key={k}><td className="td">{b.label}</td><td className="td text-right">{b.entitlement}</td><td className="td text-right">{b.used + b.pending_or_booked}</td><td className="td text-right font-semibold">{b.available}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (c.type === "applications") {
    return (
      <div className="card divide-y divide-slate-100">
        {c.applications.map((a: any) => (
          <div key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
            <div className="min-w-0"><p className="truncate font-medium">{a.form_name} <span className="font-normal text-slate-400">{a.reference || "draft"}</span></p>
              <p className="truncate text-xs text-slate-500">{a.approval_stage || "—"}</p></div>
            <StatusBadge status={a.status} />
          </div>
        ))}
        <button className="w-full px-3 py-2 text-left text-xs font-medium text-brand-700 hover:bg-slate-50" onClick={onOpenApp}>Open My Applications →</button>
      </div>
    );
  }
  if (c.type === "submission_result") {
    return (
      <div className="card flex items-start gap-3 border-emerald-200 bg-emerald-50 p-3">
        <CheckCircle2 className="mt-0.5 h-5 w-5 flex-none text-emerald-600" />
        <div className="text-sm">
          <p className="font-semibold text-emerald-900">{c.form_name} submitted</p>
          <p className="text-emerald-800">Reference <span className="font-mono font-semibold">{c.reference}</span> · {c.destination}</p>
          <div className="mt-1"><StatusBadge status={c.status} /></div>
        </div>
      </div>
    );
  }
  if (c.type === "form_preview") {
    return (
      <div className="card p-3 text-sm">
        <p className="mb-2 flex items-center gap-1.5 font-semibold text-slate-800"><FileText className="h-4 w-4 text-brand-600" />{c.form_name} preview</p>
        <dl className="grid grid-cols-[minmax(0,40%)_1fr] gap-x-3 gap-y-1">
          {c.rows.filter((r: PreviewRow) => r.display).map((r: PreviewRow) => (
            <div key={r.id} className="contents"><dt className="text-slate-500">{r.label}</dt><dd className="font-medium text-slate-800">{r.display}</dd></div>
          ))}
        </dl>
        {c.approval_required && <p className="mt-2 rounded-lg bg-violet-50 px-2 py-1.5 text-xs text-violet-700">Needs approval from {c.approver_name || "your manager"}: {c.approval_reasons.join("; ")}</p>}
        <p className="mt-2 text-xs text-slate-500">Edit fields or confirm in the form panel.</p>
      </div>
    );
  }
  if (c.type === "approval_update") {
    return null;
  }
  return null;
}

function FormPanel({ state, disabled, onAction }: { state: ConvState | null; disabled: boolean; onAction: (a: string, extra?: any, label?: string) => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (!state || !state.form_id) {
    return (
      <aside className="hidden w-96 flex-none border-l border-slate-200 bg-white xl:block">
        <div className="border-b border-slate-200 px-4 py-3"><p className="text-sm font-semibold text-slate-900">Application form</p></div>
        <div className="p-6 text-center text-sm text-slate-500">
          <FileText className="mx-auto mb-2 h-8 w-8 text-slate-300" />
          {state?.reference ? <>Last submission: <span className="font-mono">{state.reference}</span></> : "The structured form appears here as soon as the assistant identifies what you need."}
        </div>
      </aside>
    );
  }
  const canConfirm = ["awaiting_confirmation", "failed_submission"].includes(state.stage);
  const done = ["submitted", "pending_approval"].includes(state.stage);
  const editable = !done && !disabled;
  const rows = state.rows;
  const filled = rows.filter((r) => !r.readonly && r.required && r.value !== null && r.value !== "" && r.value !== undefined).length;
  const required = rows.filter((r) => !r.readonly && r.required).length;

  return (
    <aside className="hidden w-96 flex-none flex-col border-l border-slate-200 bg-white xl:flex">
      <div className="border-b border-slate-200 px-4 py-3">
        <div className="flex items-center justify-between">
          <p className="text-sm font-semibold text-slate-900">{state.form_name}</p>
          <StatusBadge status={done ? (state.stage === "pending_approval" ? "Pending Approval" : "Submitted") : canConfirm ? "Awaiting Confirmation" : state.stage === "failed_submission" ? "Failed" : "Draft"} />
        </div>
        <div className="mt-2 h-1.5 rounded-full bg-slate-100"><div className="h-1.5 rounded-full bg-brand-500 transition-all" style={{ width: `${required ? (filled / required) * 100 : 0}%` }} /></div>
        <p className="mt-1 text-xs text-slate-500">{filled} of {required} required fields · {STAGE_LABEL[state.stage] || state.stage}</p>
      </div>
      <div className="flex-1 space-y-1 overflow-y-auto p-3">
        {rows.map((r) => (
          <div key={r.id} className={cx("rounded-lg px-2.5 py-2", r.error ? "bg-red-50" : state.pending_field === r.id ? "bg-amber-50" : "hover:bg-slate-50")}>
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500">{r.label}{r.required && !r.readonly && <span className="text-red-500"> *</span>}</span>
              {!r.readonly && editable && editing !== r.id && (
                <button className="rounded p-0.5 text-slate-400 hover:text-brand-600" onClick={() => setEditing(r.id)} aria-label={`Edit ${r.label}`}><Pencil className="h-3.5 w-3.5" /></button>
              )}
            </div>
            {editing === r.id ? (
              <FieldEditor row={r} onCancel={() => setEditing(null)} onSave={(v, label, attachmentId) => {
                setEditing(null);
                onAction("edit", attachmentId ? { field: r.id, attachment_id: attachmentId } : { field: r.id, value: v }, `Edit ${r.label}: ${label}`);
              }} />
            ) : (
              <p className={cx("text-sm", r.display ? "text-slate-800" : "italic text-slate-400")}>
                {r.display || (r.required ? (state.pending_field === r.id ? "Waiting for your answer…" : "Not provided yet") : "Optional")}
              </p>
            )}
            {r.error && <p className="mt-0.5 text-xs text-red-600">{r.error}</p>}
          </div>
        ))}
        {state.validation_errors?.number_of_days && <p className="rounded-lg bg-red-50 px-2.5 py-2 text-xs text-red-700">{state.validation_errors.number_of_days}</p>}
        {state.approval_required && (
          <div className="rounded-lg border border-violet-200 bg-violet-50 p-2.5 text-xs text-violet-800">
            <p className="font-semibold">Approval required{state.approver_name ? ` · ${state.approver_name}` : ""}</p>
            <ul className="mt-1 list-disc pl-4">{state.approval_reasons.map((x) => <li key={x}>{x}</li>)}</ul>
          </div>
        )}
        {done && state.reference && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
            <p className="flex items-center gap-1.5 font-semibold"><CheckCircle2 className="h-4 w-4" />Submitted</p>
            <p>Reference <span className="font-mono font-semibold">{state.reference}</span></p>
          </div>
        )}
      </div>
      {!done && (
        <div className="space-y-2 border-t border-slate-200 p-3">
          {canConfirm && <p className="text-xs text-slate-500">Please review the details. Nothing is submitted until you confirm.</p>}
          <button className="btn-primary w-full" disabled={!canConfirm || disabled} onClick={() => onAction("confirm", {}, "Confirm and submit")}>
            <Check className="h-4 w-4" />{state.stage === "failed_submission" ? "Retry submission" : "Confirm & submit"}
          </button>
          <div className="grid grid-cols-2 gap-2">
            <button className="btn-secondary" disabled={disabled} onClick={() => onAction("save_draft", {}, "Save as draft")}><Save className="h-4 w-4" />Save draft</button>
            <button className="btn-danger" disabled={disabled} onClick={() => onAction("cancel", {}, "Cancel")}><X className="h-4 w-4" />Cancel</button>
          </div>
        </div>
      )}
    </aside>
  );
}

function FieldEditor({ row, onSave, onCancel }: { row: PreviewRow; onSave: (v: any, label: string, attachmentId?: string) => void; onCancel: () => void }) {
  const [v, setV] = useState<any>(row.value ?? (row.type === "date_range" ? { start: "", end: "" } : ""));
  const [busy, setBusy] = useState(false);
  const save = () => {
    if (row.type === "dropdown" || row.type === "radio") return onSave(v, row.options.find((o) => o.value === v)?.label || v);
    if (row.type === "date_range") return onSave(v, `${v.start} – ${v.end}`);
    if (row.type === "checkbox") return onSave(!!v, v ? "Yes" : "No");
    onSave(v, String(v));
  };
  let control;
  if (row.type === "dropdown" || row.type === "radio") {
    control = <select className="input" value={v || ""} onChange={(e) => setV(e.target.value)}><option value="" disabled>Choose…</option>{row.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
  } else if (row.type === "date") {
    control = <input type="date" className="input" value={v || ""} onChange={(e) => setV(e.target.value)} />;
  } else if (row.type === "date_range") {
    control = <div className="flex gap-1"><input type="date" className="input" value={v.start || ""} onChange={(e) => setV({ ...v, start: e.target.value })} /><input type="date" className="input" value={v.end || ""} onChange={(e) => setV({ ...v, end: e.target.value })} /></div>;
  } else if (row.type === "long_text") {
    control = <textarea className="input" rows={3} value={v || ""} onChange={(e) => setV(e.target.value)} />;
  } else if (row.type === "number") {
    control = <input type="number" className="input" value={v ?? ""} onChange={(e) => setV(e.target.value === "" ? "" : Number(e.target.value))} />;
  } else if (row.type === "checkbox") {
    control = <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!v} onChange={(e) => setV(e.target.checked)} />Yes</label>;
  } else if (row.type === "file") {
    control = <input type="file" className="text-sm" disabled={busy} onChange={async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      setBusy(true);
      try { const r = await api.upload<{ id: string; name: string }>("/api/attachments", f); onSave(r, r.name, r.id); } finally { setBusy(false); }
    }} />;
  } else {
    control = <input className="input" type={row.type === "email" ? "email" : "text"} value={v || ""} onChange={(e) => setV(e.target.value)} />;
  }
  return (
    <div className="mt-1 space-y-1.5">
      {control}
      {row.type !== "file" && (
        <div className="flex gap-1.5">
          <button className="btn-primary px-2 py-1 text-xs" onClick={save}>Save</button>
          <button className="btn-ghost px-2 py-1 text-xs" onClick={onCancel}>Cancel</button>
        </div>
      )}
    </div>
  );
}
