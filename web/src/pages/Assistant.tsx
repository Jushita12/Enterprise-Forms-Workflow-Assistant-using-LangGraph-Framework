import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Eraser, MessageSquarePlus, Paperclip, PanelRightClose, PanelRightOpen, SendHorizonal, Wrench, X, CircleAlert, Ban, CheckCircle2, BellRing } from "lucide-react";
import { api, fileToBase64 } from "../lib/api";
import { navigate, useSession } from "../lib/session";
import { ago, fmtTime, ms } from "../lib/format";
import { Button, cx, Spinner } from "../components/ui";
import { FormPreview, type WorkflowView } from "../components/FormPreview";

interface Msg {
  id: string;
  role: "user" | "assistant" | "system" | "event";
  content: string;
  metadata: any;
  createdAt: string;
  pending?: boolean;
}
interface ConvSummary {
  id: string;
  title: string;
  updatedAt: string;
  lastMessage: string | null;
}

function useWide() {
  const q = "(min-width: 1280px)";
  const [wide, setWide] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const h = () => setWide(m.matches);
    m.addEventListener("change", h);
    return () => m.removeEventListener("change", h);
  }, []);
  return wide;
}

let queued: string | null = null;
/** Queue a prompt to be sent when the assistant page opens (used by dashboard quick actions). */
export function queuePrompt(p: string) {
  queued = p;
}

const SUGGESTIONS = [
  "I want to apply for annual leave next Monday and Tuesday.",
  "Can you check my remaining leave balance?",
  "I need to submit a business expense claim.",
  "I want to request access to a company system.",
  "I started a leave application yesterday. Can I continue it?",
  "What's the status of my applications?",
];

function renderText(text: string) {
  return text.split("\n").map((line, i) => (
    <p key={i} className={cx(line.startsWith("• ") && "pl-1", !line && "h-2")}>{line}</p>
  ));
}

function ToolChips({ events }: { events: any[] }) {
  const done = (events ?? []).filter((e) => e.type === "tool_end" || e.type === "tool_blocked" || e.type === "limit");
  if (!done.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {done.map((e, i) => (
        <span key={i} title={e.detail} className={cx("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] ring-1 ring-inset",
          e.status === "success" ? "bg-slate-50 text-slate-600 ring-slate-200" : e.status === "blocked" ? "bg-orange-50 text-orange-700 ring-orange-200" : "bg-red-50 text-red-700 ring-red-200")}>
          {e.status === "success" ? <Wrench className="size-3" /> : e.status === "blocked" ? <Ban className="size-3" /> : <CircleAlert className="size-3" />}
          {e.tool ?? e.type}{e.durationMs !== undefined ? ` · ${ms(e.durationMs)}` : ""}
        </span>
      ))}
    </div>
  );
}

export function Assistant({ conversationId }: { conversationId?: string }) {
  const { me, toast, system } = useSession();
  const [convs, setConvs] = useState<ConvSummary[]>([]);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [workflow, setWorkflow] = useState<WorkflowView | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attachments, setAttachments] = useState<Array<{ id: string; filename: string }>>([]);
  const [showPanel, setShowPanel] = useState(true);
  const [title, setTitle] = useState("New conversation");
  const endRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const wide = useWide();

  const loadConvs = useCallback(() => api<ConvSummary[]>("/conversations").then(setConvs), []);

  const loadConversation = useCallback(async (id: string) => {
    const r = await api<{ conversation: { title: string }; messages: Msg[]; workflow: WorkflowView | null }>(`/conversations/${id}`);
    setMessages(r.messages);
    setWorkflow(r.workflow);
    setTitle(r.conversation.title);
  }, []);

  const send = useCallback(async (text: string, convId: string, atts: Array<{ id: string; filename: string }> = []) => {
    const clientMessageId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const optimistic: Msg = { id: clientMessageId, role: "user", content: text || `Attached ${atts.map((a) => a.filename).join(", ")}`, metadata: { attachments: atts }, createdAt: new Date().toISOString(), pending: true };
    setMessages((m) => [...m, optimistic]);
    setSending(true);
    try {
      const r = await api<{ messages: Msg[]; workflow: WorkflowView | null; duplicate?: boolean }>(`/conversations/${convId}/messages`, { body: { text, clientMessageId, attachmentIds: atts.map((a) => a.id) } });
      setMessages((m) => [...m.filter((x) => x.id !== clientMessageId), ...r.messages]);
      setWorkflow(r.workflow);
      if (r.workflow) setShowPanel(true);
      loadConvs();
    } catch (e) {
      setMessages((m) => m.filter((x) => x.id !== clientMessageId));
      setInput(text);
      toast((e as Error).message, "error");
    } finally {
      setSending(false);
      taRef.current?.focus();
    }
  }, [loadConvs, toast]);

  // Resolve which conversation to show.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const list = await api<ConvSummary[]>("/conversations");
        if (cancelled) return;
        setConvs(list);
        if (!conversationId) {
          if (queued || list.length === 0) {
            const c = await api<{ id: string }>("/conversations", { body: {} });
            navigate(`assistant/${c.id}`);
          } else navigate(`assistant/${list[0].id}`);
          return;
        }
        await loadConversation(conversationId);
        if (cancelled) return;
        if (queued) {
          const q = queued;
          queued = null;
          await send(q, conversationId);
        }
      } catch (e) {
        toast((e as Error).message, "error");
        if (conversationId) navigate("assistant");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, loadConversation, send, toast]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, sending]);

  // While paused for approval, poll so approval decisions appear here.
  useEffect(() => {
    if (!conversationId || !workflow || !["pending_approval", "info_requested"].includes(workflow.stage)) return;
    const t = setInterval(() => loadConversation(conversationId).catch(() => undefined), 6000);
    return () => clearInterval(t);
  }, [conversationId, workflow, loadConversation]);

  if (!me) return null;

  const submit = () => {
    const text = input.trim();
    if ((!text && !attachments.length) || !conversationId || sending) return;
    setInput("");
    const atts = attachments;
    setAttachments([]);
    send(text, conversationId, atts);
  };

  const upload = async (file: File) => {
    try {
      const a = await api<{ id: string; filename: string }>("/attachments", { body: { filename: file.name, mimeType: file.type || "application/octet-stream", data: await fileToBase64(file) } });
      setAttachments((x) => [...x, a]);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };

  const onEdit = async (key: string, value: unknown) => {
    if (!workflow) return;
    try {
      const r = await api<{ workflow: WorkflowView; rejected: Array<{ message: string }>; message: Msg | null }>(`/workflows/${workflow.workflowId}/fields`, { method: "PATCH", body: { fields: { [key]: value } } });
      setWorkflow(r.workflow);
      if (r.message) setMessages((m) => [...m, r.message!]);
      if (r.rejected.length) toast(r.rejected.map((x) => x.message).join(" "), "error");
    } catch (e) {
      toast((e as Error).message, "error");
      throw e;
    }
  };

  const onConfirm = async () => {
    if (!workflow || !conversationId) return;
    setBusy("confirm");
    setSending(true);
    try {
      const r = await api<{ messages: Msg[]; workflow: WorkflowView | null }>(`/conversations/${conversationId}/confirm`, { body: { fingerprint: workflow.confirmation.fingerprint } });
      setMessages((m) => [...m, ...r.messages]);
      setWorkflow(r.workflow);
    } catch (e) {
      toast((e as Error).message, "error");
      loadConversation(conversationId);
    } finally {
      setBusy(null);
      setSending(false);
    }
  };

  const onAction = async (a: "save_draft" | "cancel" | "request_approval") => {
    if (!conversationId) return;
    if (a === "cancel" && !window.confirm("Cancel this application? The draft will be discarded.")) return;
    setBusy(a);
    try {
      const r = await api<{ messages: Msg[]; workflow: WorkflowView | null }>(`/conversations/${conversationId}/actions/${a}`, { body: {} });
      setMessages((m) => [...m, ...r.messages]);
      setWorkflow(r.workflow);
      if (a === "save_draft") toast("Draft saved", "success");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(null);
    }
  };

  const newConversation = async () => {
    const c = await api<{ id: string }>("/conversations", { body: {} });
    navigate(`assistant/${c.id}`);
  };
  const clearConversation = async () => {
    if (!conversationId || !window.confirm("Clear the messages in this conversation? Any form in progress stays saved as a draft.")) return;
    await api(`/conversations/${conversationId}/clear`, { body: {} });
    await loadConversation(conversationId);
    toast("Conversation cleared", "success");
  };

  return (
    <div className="flex h-full min-h-0">
      {/* Conversation history */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-200 bg-white lg:flex">
        <div className="p-3">
          <Button variant="secondary" className="w-full" onClick={newConversation} icon={<MessageSquarePlus className="size-4" />}>New conversation</Button>
        </div>
        <p className="px-4 pb-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">History</p>
        <ul className="scroll-thin flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
          {convs.map((c) => (
            <li key={c.id}>
              <a href={`#/assistant/${c.id}`} className={cx("block rounded-lg px-3 py-2", c.id === conversationId ? "bg-brand-50" : "hover:bg-slate-50")}>
                <p className={cx("truncate text-sm", c.id === conversationId ? "font-medium text-brand-800" : "text-slate-700")}>{c.title}</p>
                <p className="truncate text-[11px] text-slate-400">{ago(c.updatedAt)}{c.lastMessage ? ` · ${c.lastMessage}` : ""}</p>
              </a>
            </li>
          ))}
        </ul>
      </aside>

      {/* Chat */}
      <section className="flex min-w-0 flex-1 flex-col bg-canvas">
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-white px-4">
          <p className="truncate text-sm font-medium text-slate-800">{title}</p>
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" onClick={newConversation} icon={<MessageSquarePlus className="size-3.5" />} className="lg:hidden">New</Button>
            <Button size="sm" variant="ghost" onClick={clearConversation} icon={<Eraser className="size-3.5" />}>Clear</Button>
            {workflow && (
              <Button size="sm" variant="ghost" onClick={() => setShowPanel((s) => !s)} icon={showPanel ? <PanelRightClose className="size-3.5" /> : <PanelRightOpen className="size-3.5" />}>
                {showPanel ? "Hide form" : "Show form"}
              </Button>
            )}
          </div>
        </div>

        <div className="scroll-thin flex-1 overflow-y-auto px-4 py-6 md:px-8">
          <div className="mx-auto max-w-3xl space-y-4">
            {loading && <div className="flex justify-center py-10"><Spinner /></div>}
            {!loading && messages.length === 0 && (
              <div className="py-8 text-center">
                <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-brand-600 text-white shadow-sm"><Bot className="size-6" /></span>
                <h2 className="mt-4 text-lg font-semibold text-slate-900">How can I help, {me.name.split(" ")[0]}?</h2>
                <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">Describe what you need in your own words. I'll pick the right form, ask for anything missing, and show you a summary before anything is submitted.</p>
                <div className="mx-auto mt-6 grid max-w-2xl gap-2 sm:grid-cols-2">
                  {SUGGESTIONS.map((s) => (
                    <button key={s} onClick={() => conversationId && send(s, conversationId)} className="rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-left text-sm text-slate-700 shadow-sm transition hover:border-brand-200 hover:bg-brand-50/40">
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m) => {
              if (m.role === "event") {
                return (
                  <div key={m.id} className="flex justify-center">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-200/60 px-3 py-1 text-xs text-slate-600"><CheckCircle2 className="size-3.5" />{m.content}</span>
                  </div>
                );
              }
              if (m.role === "user") {
                return (
                  <div key={m.id} className="flex justify-end">
                    <div className={cx("max-w-[80%] rounded-2xl rounded-br-md bg-brand-600 px-4 py-2.5 text-sm text-white shadow-sm", m.pending && "opacity-70")}>
                      <div className="whitespace-pre-wrap">{m.content}</div>
                      {m.metadata?.attachments?.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1">{m.metadata.attachments.map((a: any) => <span key={a.id} className="inline-flex items-center gap-1 rounded bg-white/15 px-1.5 py-0.5 text-[11px]"><Paperclip className="size-3" />{a.filename}</span>)}</div>
                      )}
                    </div>
                  </div>
                );
              }
              const isUpdate = m.metadata?.kind === "approval_update";
              return (
                <div key={m.id} className="flex gap-3">
                  <span className={cx("mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg", isUpdate ? "bg-violet-100 text-violet-700" : "bg-white text-brand-600 ring-1 ring-slate-200")}>
                    {isUpdate ? <BellRing className="size-4" /> : <Bot className="size-4" />}
                  </span>
                  <div className="min-w-0 max-w-[85%]">
                    <div className={cx("space-y-0.5 rounded-2xl rounded-tl-md border px-4 py-2.5 text-sm leading-relaxed shadow-sm", isUpdate ? "border-violet-200 bg-violet-50 text-violet-950" : "border-slate-200 bg-white text-slate-800")}>
                      {renderText(m.content)}
                    </div>
                    {system?.dev?.showTrace !== false && <ToolChips events={m.metadata?.events} />}
                    <p className="mt-1 text-[10px] text-slate-400">
                      {fmtTime(m.createdAt)}
                      {system?.dev?.showTiming !== false && m.metadata?.durationMs !== undefined && ` · ${ms(m.metadata.durationMs)}`}
                      {m.metadata?.steps !== undefined && ` · ${m.metadata.steps} step${m.metadata.steps === 1 ? "" : "s"}`}
                      {system?.dev?.showTokens !== false && m.metadata?.tokens && (m.metadata.tokens.input || m.metadata.tokens.output) ? ` · ${m.metadata.tokens.input}/${m.metadata.tokens.output} tokens` : ""}
                      {m.metadata?.status && m.metadata.status !== "completed" && <span className="text-orange-600"> · {m.metadata.status}</span>}
                    </p>
                  </div>
                </div>
              );
            })}
            {sending && (
              <div className="flex gap-3">
                <span className="grid size-7 place-items-center rounded-lg bg-white text-brand-600 ring-1 ring-slate-200"><Bot className="size-4" /></span>
                <div className="rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-3 shadow-sm">
                  <span className="typing flex gap-1" aria-label="Assistant is typing"><span className="size-1.5 rounded-full bg-slate-400" /><span className="size-1.5 rounded-full bg-slate-400" /><span className="size-1.5 rounded-full bg-slate-400" /></span>
                </div>
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>

        <div className="border-t border-slate-200 bg-white px-4 py-3 md:px-8">
          <div className="mx-auto max-w-3xl">
            {attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {attachments.map((a) => (
                  <span key={a.id} className="inline-flex items-center gap-1.5 rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-700">
                    <Paperclip className="size-3" />{a.filename}
                    <button onClick={() => setAttachments((x) => x.filter((y) => y.id !== a.id))} aria-label={`Remove ${a.filename}`}><X className="size-3" /></button>
                  </span>
                ))}
              </div>
            )}
            <div className="flex items-end gap-2 rounded-xl border border-slate-300 bg-white p-2 shadow-sm focus-within:border-brand-500 focus-within:ring-2 focus-within:ring-brand-100">
              <input ref={fileRef} type="file" className="hidden" accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.txt,.doc,.docx" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
              <button onClick={() => fileRef.current?.click()} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100" aria-label="Attach a file" title="Attach a file (PDF, image, Office, text; max 5 MB)">
                <Paperclip className="size-4" />
              </button>
              <textarea
                ref={taRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                }}
                rows={1}
                placeholder="Message the assistant… e.g. “I need sick leave tomorrow”"
                className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-1 py-2 text-sm outline-none placeholder:text-slate-400"
                aria-label="Message"
              />
              <Button variant="primary" onClick={submit} disabled={sending || (!input.trim() && !attachments.length)} icon={<SendHorizonal className="size-4" />} aria-label="Send">
                <span className="hidden sm:inline">Send</span>
              </Button>
            </div>
            <p className="mt-1.5 text-center text-[10px] text-slate-400">
              {system?.model.mode === "demo" ? "Demo mode: responses come from a deterministic model running through the Pi agent loop." : `Model: ${system?.model.label}.`} Nothing is submitted without your confirmation.
            </p>
          </div>
        </div>
      </section>

      {/* Form preview */}
      {workflow && showPanel && wide && (
        <aside className="w-[380px] shrink-0 border-l border-slate-200 bg-white">
          <FormPreview wf={workflow} busy={busy} onEdit={onEdit} onConfirm={onConfirm} onAction={onAction} />
        </aside>
      )}
      {workflow && showPanel && !wide && (
        <div className="fixed inset-x-0 bottom-0 z-30 max-h-[70vh] overflow-hidden rounded-t-2xl border-t border-slate-200 bg-white shadow-2xl">
          <div className="flex justify-end p-2"><button onClick={() => setShowPanel(false)} className="rounded p-1 text-slate-500" aria-label="Close form"><X className="size-4" /></button></div>
          <div className="h-[60vh]"><FormPreview wf={workflow} busy={busy} onEdit={onEdit} onConfirm={onConfirm} onAction={onAction} /></div>
        </div>
      )}
    </div>
  );
}
