import { ReactNode, useEffect } from "react";
import { Loader2, X } from "lucide-react";

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

const STATUS_STYLES: Record<string, string> = {
  Draft: "bg-slate-100 text-slate-700 ring-slate-200",
  "Awaiting Confirmation": "bg-amber-50 text-amber-700 ring-amber-200",
  Submitted: "bg-sky-50 text-sky-700 ring-sky-200",
  "Pending Approval": "bg-violet-50 text-violet-700 ring-violet-200",
  Approved: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  Rejected: "bg-red-50 text-red-700 ring-red-200",
  Failed: "bg-red-50 text-red-700 ring-red-200",
  Cancelled: "bg-slate-100 text-slate-500 ring-slate-200",
  active: "bg-sky-50 text-sky-700 ring-sky-200",
  paused: "bg-amber-50 text-amber-700 ring-amber-200",
  pending_approval: "bg-violet-50 text-violet-700 ring-violet-200",
  completed: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  failed: "bg-red-50 text-red-700 ring-red-200",
  cancelled: "bg-slate-100 text-slate-500 ring-slate-200",
  ok: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  error: "bg-red-50 text-red-700 ring-red-200",
  blocked: "bg-orange-50 text-orange-700 ring-orange-200",
  retry: "bg-amber-50 text-amber-700 ring-amber-200",
  started: "bg-slate-100 text-slate-600 ring-slate-200",
  invalid: "bg-amber-50 text-amber-700 ring-amber-200",
};

export function StatusBadge({ status }: { status: string }) {
  const label = status.replace(/_/g, " ");
  return (
    <span className={cx("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap",
      STATUS_STYLES[status] || "bg-slate-100 text-slate-600 ring-slate-200")}>
      {label.charAt(0).toUpperCase() + label.slice(1)}
    </span>
  );
}

export function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return <Loader2 className={cx("animate-spin text-slate-400", className)} aria-label="Loading" />;
}

export function Empty({ icon, title, hint }: { icon?: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-center text-slate-500">
      {icon && <div className="mb-3 text-slate-300">{icon}</div>}
      <p className="font-medium text-slate-600">{title}</p>
      {hint && <p className="mt-1 text-sm">{hint}</p>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="page-title">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-slate-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex gap-2">{actions}</div>}
    </div>
  );
}

export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 pt-16" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title}
        className={cx("card w-full", wide ? "max-w-4xl" : "max-w-xl")} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h2 className="font-semibold text-slate-900">{title}</h2>
          <button className="btn-ghost p-1.5" onClick={onClose} aria-label="Close"><X className="h-4 w-4" /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

export function LockedPanel({ what }: { what: string }) {
  return (
    <div className="card p-10 text-center">
      <p className="font-medium text-slate-700">Administrator access required</p>
      <p className="mt-1 text-sm text-slate-500">{what} is restricted to administrators. Switch to "Priya Nair (Administrator)" in the test account menu to view it.</p>
    </div>
  );
}

export function fmtDate(s?: string | null, withTime = false) {
  if (!s) return "—";
  const d = new Date(s.length === 10 ? s + "T00:00:00" : s + (s.endsWith("Z") || s.includes("+") ? "" : "Z"));
  if (isNaN(d.getTime())) return s;
  return withTime
    ? d.toLocaleString(undefined, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
}

// Tiny markdown: **bold**, "- " bullet lists, paragraphs.
export function Markdown({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/);
  const inline = (s: string, key: number) => {
    const parts = s.split(/(\*\*[^*]+\*\*)/g);
    return (
      <span key={key}>
        {parts.map((p, i) => (p.startsWith("**") && p.endsWith("**") ? <strong key={i} className="font-semibold">{p.slice(2, -2)}</strong> : <span key={i}>{p}</span>))}
      </span>
    );
  };
  return (
    <div className="space-y-2">
      {blocks.map((b, i) => {
        const lines = b.split("\n");
        const bullets = lines.filter((l) => l.trim().startsWith("- "));
        if (bullets.length && bullets.length === lines.length - (lines[0].trim().startsWith("- ") ? 0 : 1)) {
          const head = lines[0].trim().startsWith("- ") ? null : lines[0];
          return (
            <div key={i}>
              {head && <p>{inline(head, 0)}</p>}
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {bullets.map((l, j) => <li key={j}>{inline(l.trim().slice(2), j)}</li>)}
              </ul>
            </div>
          );
        }
        return <p key={i}>{lines.map((l, j) => <span key={j}>{inline(l, j)}{j < lines.length - 1 && <br />}</span>)}</p>;
      })}
    </div>
  );
}

export function StatCard({ label, value, icon, tone = "slate" }: { label: string; value: ReactNode; icon?: ReactNode; tone?: string }) {
  const tones: Record<string, string> = {
    slate: "bg-slate-100 text-slate-600", blue: "bg-brand-50 text-brand-600", amber: "bg-amber-50 text-amber-600",
    green: "bg-emerald-50 text-emerald-600", red: "bg-red-50 text-red-600", violet: "bg-violet-50 text-violet-600",
  };
  return (
    <div className="card flex items-center gap-3 p-4">
      {icon && <div className={cx("rounded-lg p-2.5", tones[tone])}>{icon}</div>}
      <div>
        <p className="text-xs font-medium text-slate-500">{label}</p>
        <p className="text-2xl font-semibold text-slate-900">{value}</p>
      </div>
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-1.5 text-sm">
      <span className="text-slate-700">{label}</span>
      <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}
        className={cx("relative h-5 w-9 rounded-full transition", checked ? "bg-brand-600" : "bg-slate-300")}>
        <span className={cx("absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition", checked ? "left-[18px]" : "left-0.5")} />
      </button>
    </label>
  );
}
