import { getDb, json } from "../db/database.js";
import { notFound, permissionError } from "../lib/errors.js";
import { simulateBackend } from "./simulation.js";

export interface Employee {
  id: string;
  name: string;
  department: string;
  jobTitle: string;
  managerId: string | null;
  managerName: string | null;
  email: string;
  phone: string | null;
  role: "employee" | "manager" | "admin";
  permissions: string[];
  approverRoles: string[];
  requiresAdditionalApproval: boolean;
  employmentStatus: string;
  avatarColor: string;
}

export interface LeaveBalance {
  leaveType: string;
  entitled: number;
  used: number;
  pending: number;
  available: number;
}

type Row = Record<string, any>;
function map(r: Row): Employee {
  return {
    id: r.id, name: r.name, department: r.department, jobTitle: r.job_title, managerId: r.manager_id, managerName: r.manager_name ?? null,
    email: r.email, phone: r.phone, role: r.role, permissions: json.parse(r.permissions, []), approverRoles: json.parse(r.approver_roles, []),
    requiresAdditionalApproval: !!r.requires_additional_approval, employmentStatus: r.employment_status, avatarColor: r.avatar_color,
  };
}

const SELECT = `SELECT e.*, m.name AS manager_name FROM employees e LEFT JOIN employees m ON m.id = e.manager_id`;

export const employeeService = {
  find(id: string): Employee | undefined {
    const r = getDb().prepare(`${SELECT} WHERE e.id=?`).get(id) as Row | undefined;
    return r ? map(r) : undefined;
  },
  get(id: string): Employee {
    const e = this.find(id);
    if (!e) throw notFound(`Employee ${id} not found`);
    return e;
  },
  list(): Employee[] {
    return (getDb().prepare(`${SELECT} ORDER BY CASE e.role WHEN 'employee' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, e.id`).all() as Row[]).map(map);
  },
  /** Backend API: profile lookup with access control (self, own manager chain, or admin). */
  async getProfile(requester: Employee, employeeId: string): Promise<Employee> {
    if (requester.id !== employeeId && requester.role !== "admin") {
      const target = this.find(employeeId);
      if (!target || target.managerId !== requester.id) throw permissionError("You can only view your own employee profile.");
    }
    return simulateBackend("profile", () => this.get(employeeId));
  },
  balancesSync(employeeId: string): LeaveBalance[] {
    const rows = getDb().prepare("SELECT * FROM leave_balances WHERE employee_id=? ORDER BY leave_type").all(employeeId) as Row[];
    return rows.map((r) => ({ leaveType: r.leave_type, entitled: r.entitled, used: r.used, pending: r.pending, available: +(r.entitled - r.used - r.pending).toFixed(2) }));
  },
  async getLeaveBalance(requester: Employee, employeeId: string): Promise<LeaveBalance[]> {
    if (requester.id !== employeeId && requester.role !== "admin") throw permissionError("You can only view your own leave balance.");
    return simulateBackend("leave_balance", () => this.balancesSync(employeeId));
  },
  adjustBalance(employeeId: string, leaveType: string, delta: { used?: number; pending?: number }) {
    getDb()
      .prepare("UPDATE leave_balances SET used = used + ?, pending = MAX(0, pending + ?) WHERE employee_id=? AND leave_type=?")
      .run(delta.used ?? 0, delta.pending ?? 0, employeeId, leaveType);
  },
  hasPermission(e: Employee, perm: string): boolean {
    return e.permissions.includes(perm);
  },
};
