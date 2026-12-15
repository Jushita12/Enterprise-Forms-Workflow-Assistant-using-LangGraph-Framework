import { createContext, useCallback, useContext, useEffect, useState } from "react";
import {
  Activity, Bot, CheckSquare, ChevronDown, FileStack, FolderOpen, LayoutDashboard, ListTree, Lock, ScrollText,
  Settings as SettingsIcon, ShieldAlert,
} from "lucide-react";
import { api, currentEmployeeId, EMPLOYEE_KEY, EmployeeSummary, Me, Meta } from "./lib/api";
import { cx } from "./lib/ui";
import Dashboard from "./pages/Dashboard";
import Assistant from "./pages/Assistant";
import Applications from "./pages/Applications";
import Templates from "./pages/Templates";
import Monitor from "./pages/Monitor";
import Logs from "./pages/Logs";
import Settings from "./pages/Settings";
import Approvals from "./pages/Approvals";

interface AppCtx {
  me: Me | null;
  meta: Meta | null;
  isAdmin: boolean;
  isApprover: boolean;
  navigate: (route: string) => void;
  route: string;
  params: URLSearchParams;
  refreshMe: () => void;
}

const Ctx = createContext<AppCtx>(null as unknown as AppCtx);
export const useApp = () => useContext(Ctx);

function parseHash() {
  const h = window.location.hash.replace(/^#\/?/, "");
  const [route, q] = h.split("?");
  return { route: route || "dashboard", params: new URLSearchParams(q || "") };
}

const NAV = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "assistant", label: "AI Assistant", icon: Bot },
  { id: "applications", label: "My Applications", icon: FolderOpen },
  { id: "approvals", label: "Approvals", icon: CheckSquare, approver: true },
  { id: "templates", label: "Form Templates", icon: FileStack },
  { id: "monitor", label: "Workflow Monitor", icon: ListTree, admin: true },
  { id: "logs", label: "Agent Execution Logs", icon: ScrollText, admin: true },
  { id: "settings", label: "Settings", icon: SettingsIcon, admin: true },
];

const ROLE_LABEL: Record<string, string> = {
  E1001: "Employee A", E1002: "Employee B", E1003: "Employee C", E1004: "Employee D",
  M2001: "Approver", M2002: "Approver", A9001: "Administrator",
};

export default function App() {
  const [{ route, params }, setLoc] = useState(parseHash());
  const [me, setMe] = useState<Me | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [employees, setEmployees] = useState<EmployeeSummary[]>([]);
  const [menu, setMenu] = useState(false);
  const [empKey, setEmpKey] = useState(currentEmployeeId());

  useEffect(() => {
    const h = () => setLoc(parseHash());
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);

  const refreshMe = useCallback(() => {
    api.get<Me>("/api/me").then(setMe).catch(() => setMe(null));
    api.get<Meta>("/api/meta").then(setMeta).catch(() => {});
  }, []);

  useEffect(() => {
    api.get<EmployeeSummary[]>("/api/employees").then(setEmployees).catch(() => {});
  }, []);
  useEffect(refreshMe, [empKey, refreshMe]);

  const navigate = (r: string) => {
    window.location.hash = "/" + r;
  };

  const switchEmployee = (id: string) => {
    localStorage.setItem(EMPLOYEE_KEY, id);
    setEmpKey(id);
    setMenu(false);
    navigate("dashboard");
  };

  const isAdmin = !!me?.roles.includes("admin");
  const isApprover = !!me && (me.roles.includes("approver") || isAdmin);

  let page;
  switch (route) {
    case "assistant": page = <Assistant key={empKey} />; break;
    case "applications": page = <Applications key={empKey} />; break;
    case "templates": page = <Templates key={empKey} />; break;
    case "monitor": page = <Monitor key={empKey} />; break;
    case "logs": page = <Logs key={empKey} />; break;
    case "settings": page = <Settings key={empKey} />; break;
    case "approvals": page = <Approvals key={empKey} />; break;
    default: page = <Dashboard key={empKey} />;
  }

  return (
    <Ctx.Provider value={{ me, meta, isAdmin, isApprover, navigate, route, params, refreshMe }}>
      <div className="flex min-h-screen">
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-slate-200 bg-white md:flex">
          <div className="flex items-center gap-2.5 border-b border-slate-200 px-5 py-4">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 text-white"><FileStack className="h-4 w-4" /></div>
            <div className="leading-tight">
              <p className="text-sm font-semibold text-slate-900">Northwind</p>
              <p className="text-xs text-slate-500">Forms & Workflow</p>
            </div>
          </div>
          <nav className="flex-1 space-y-0.5 p-3" aria-label="Main">
            {NAV.map((n) => {
              if (n.approver && !isApprover) return null;
              const locked = n.admin && !isAdmin;
              const Icon = n.icon;
              return (
                <a key={n.id} href={`#/${n.id}`}
                  className={cx("flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition",
                    route === n.id ? "bg-brand-50 text-brand-700" : "text-slate-600 hover:bg-slate-100")}>
                  <Icon className="h-4 w-4" />
                  <span className="flex-1">{n.label}</span>
                  {locked && <Lock className="h-3.5 w-3.5 text-slate-400" aria-label="Admin only" />}
                </a>
              );
            })}
          </nav>
          <div className="border-t border-slate-200 p-3 text-xs text-slate-500">
            <div className="flex items-center gap-1.5"><Activity className="h-3.5 w-3.5" />
              {meta ? (meta.llm_mode === "llm" ? `LLM mode · ${meta.model}` : "Deterministic mode (no API key)") : "…"}
            </div>
            {meta && <div className="mt-1">Business date: {meta.today}</div>}
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col md:pl-60">
          <div className="flex items-center gap-2 bg-amber-50 px-4 py-1.5 text-xs text-amber-800 border-b border-amber-200">
            <ShieldAlert className="h-3.5 w-3.5 flex-none" />
            <span><strong>Development / demo environment.</strong> Mock authentication and simulated company systems. Not production security.</span>
          </div>
          <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-slate-200 bg-white/90 px-4 py-2.5 backdrop-blur md:px-6">
            <select className="input w-auto md:hidden" value={route} onChange={(e) => navigate(e.target.value)} aria-label="Navigate">
              {NAV.filter((n) => !n.approver || isApprover).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}
            </select>
            <div className="hidden text-sm text-slate-500 md:block">{NAV.find((n) => n.id === route)?.label || "Dashboard"}</div>
            <div className="relative">
              <button className="btn-secondary" onClick={() => setMenu(!menu)} aria-haspopup="listbox" aria-expanded={menu}>
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand-100 text-xs font-semibold text-brand-700">
                  {me?.name.split(" ").map((p) => p[0]).slice(0, 2).join("")}
                </span>
                <span className="text-left leading-tight">
                  <span className="block text-sm">{me?.name || "Select account"}</span>
                  <span className="block text-[11px] font-normal text-slate-500">Test account · {ROLE_LABEL[me?.id || ""] || ""}</span>
                </span>
                <ChevronDown className="h-4 w-4 text-slate-400" />
              </button>
              {menu && (
                <div className="card absolute right-0 mt-1 w-96 overflow-hidden p-1" role="listbox">
                  <p className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Switch test account (mock auth)</p>
                  {employees.map((e) => (
                    <button key={e.id} role="option" aria-selected={e.id === me?.id} onClick={() => switchEmployee(e.id)}
                      className={cx("block w-full rounded-lg px-3 py-2 text-left hover:bg-slate-50", e.id === me?.id && "bg-brand-50")}>
                      <span className="flex items-center justify-between text-sm font-medium text-slate-800">
                        {e.name} <span className="text-xs font-normal text-slate-400">{e.id} · {ROLE_LABEL[e.id]}</span>
                      </span>
                      <span className="block text-xs text-slate-500">{e.job_title}, {e.department}</span>
                      <span className="block text-xs text-slate-400">{e.profile_note}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </header>
          <main className={cx("flex-1", route === "assistant" ? "" : "p-4 md:p-6")} onClick={() => menu && setMenu(false)}>
            {page}
          </main>
        </div>
      </div>
    </Ctx.Provider>
  );
}
