import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, getEmployeeId, setEmployeeId } from "./api";

export interface EmployeeLite {
  id: string;
  name: string;
  department: string;
  jobTitle: string;
  role: string;
  avatarColor: string;
  managerName: string | null;
  employmentStatus: string;
}
export interface Me extends EmployeeLite {
  email: string;
  managerId: string | null;
  permissions: string[];
  approverRoles: string[];
  requiresAdditionalApproval: boolean;
  balances: Array<{ leaveType: string; entitled: number; used: number; pending: number; available: number }>;
  forms: Array<{ id: string; name: string; category: string; description: string; icon?: string; allowed: boolean }>;
  isApprover: boolean;
  isAdmin: boolean;
}
export interface SystemInfo {
  model: { mode: "demo" | "llm"; label: string; reason?: string };
  today: string;
  dev: { showTrace: boolean; showTokens: boolean; showTiming: boolean; detailedLogging: boolean };
}

export const staticPreview = import.meta.env.VITE_STATIC_PREVIEW === "true";

const previewEmployee: Me = {
  id: "E1001",
  name: "Aisha Rahman",
  department: "People",
  jobTitle: "People Operations Specialist",
  role: "employee",
  avatarColor: "#4f46e5",
  managerName: "Daniel Lee",
  employmentStatus: "active",
  email: "aisha.rahman@example.com",
  managerId: "M2001",
  permissions: [],
  approverRoles: [],
  requiresAdditionalApproval: false,
  balances: [
    { leaveType: "annual", entitled: 20, used: 8, pending: 2, available: 10 },
    { leaveType: "sick", entitled: 10, used: 1, pending: 0, available: 9 },
  ],
  forms: [
    { id: "leave", name: "Leave request", category: "HR", description: "Request time off", icon: "calendar", allowed: true },
    { id: "it-access", name: "IT access", category: "IT", description: "Request system access", icon: "key", allowed: true },
    { id: "business", name: "Business request", category: "Business", description: "Submit a business request", icon: "briefcase", allowed: true },
    { id: "expense", name: "Expense claim", category: "Finance", description: "Claim a business expense", icon: "receipt", allowed: true },
  ],
  isApprover: false,
  isAdmin: false,
};

const previewSystem: SystemInfo = {
  model: { mode: "demo", label: "Static preview" },
  today: new Date().toISOString().slice(0, 10),
  dev: { showTrace: false, showTokens: false, showTiming: false, detailedLogging: false },
};

interface Session {
  employees: EmployeeLite[];
  me: Me | null;
  system: SystemInfo | null;
  staticPreview: boolean;
  switchEmployee(id: string): void;
  refresh(): Promise<void>;
  toast(message: string, tone?: "error" | "success" | "info"): void;
  toastState: { message: string; tone: "error" | "success" | "info" } | null;
  clearToast(): void;
  version: number;
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [employees, setEmployees] = useState<EmployeeLite[]>(staticPreview ? [previewEmployee] : []);
  const [me, setMe] = useState<Me | null>(staticPreview ? previewEmployee : null);
  const [system, setSystem] = useState<SystemInfo | null>(staticPreview ? previewSystem : null);
  const [toastState, setToast] = useState<Session["toastState"]>(null);
  const [version, setVersion] = useState(0);

  const refresh = useCallback(async () => {
    if (staticPreview) return;
    const [list, sys] = await Promise.all([api<EmployeeLite[]>("/employees"), api<SystemInfo>("/system")]);
    setEmployees(list);
    setSystem(sys);
    if (!getEmployeeId() || !list.some((e) => e.id === getEmployeeId())) setEmployeeId(list[0].id);
    setMe(await api<Me>("/me"));
  }, []);

  useEffect(() => {
    refresh().catch((e) => setToast({ message: `Could not reach the server: ${e.message}`, tone: "error" }));
  }, [refresh]);

  const switchEmployee = useCallback(
    async (id: string) => {
      if (staticPreview) return;
      setEmployeeId(id);
      const next = await api<Me>("/me");
      window.location.hash = "#/dashboard";
      setMe(next);
      setVersion((v) => v + 1);
    },
    [],
  );

  const toast = useCallback((message: string, tone: "error" | "success" | "info" = "info") => setToast({ message, tone }), []);
  const clearToast = useCallback(() => setToast(null), []);
  const refreshAll = useCallback(async () => {
    if (staticPreview) return;
    await refresh();
    setVersion((v) => v + 1);
  }, [refresh]);
  const value = useMemo(
    () => ({ employees, me, system, staticPreview, switchEmployee, refresh: refreshAll, toast, toastState, clearToast, version }),
    [employees, me, system, switchEmployee, refreshAll, toast, toastState, clearToast, version],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const s = useContext(Ctx);
  if (!s) throw new Error("SessionProvider missing");
  return s;
}

export function useHashRoute(): [string, string[]] {
  const read = () => (window.location.hash.replace(/^#\/?/, "") || "dashboard").split("/");
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const h = () => setParts(read());
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);
  return [parts[0], parts.slice(1)];
}

export const navigate = (path: string) => {
  window.location.hash = `#/${path}`;
};
