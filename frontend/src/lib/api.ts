// Thin API client. Mock authentication: the selected test employee is sent as X-Employee-Id.

export const EMPLOYEE_KEY = "efa.employee";

export function currentEmployeeId(): string {
  return localStorage.getItem(EMPLOYEE_KEY) || "E1001";
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, path: string, body?: unknown, isForm = false): Promise<T> {
  const headers: Record<string, string> = { "X-Employee-Id": currentEmployeeId() };
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    if (isForm) payload = body as FormData;
    else {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
  }
  const res = await fetch(path, { method, headers, body: payload });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = await res.json();
      msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, msg);
  }
  const ct = res.headers.get("content-type") || "";
  return (ct.includes("application/json") ? res.json() : res.text()) as Promise<T>;
}

export const api = {
  get: <T,>(p: string) => request<T>("GET", p),
  post: <T,>(p: string, b?: unknown) => request<T>("POST", p, b ?? {}),
  put: <T,>(p: string, b?: unknown) => request<T>("PUT", p, b ?? {}),
  del: <T,>(p: string) => request<T>("DELETE", p),
  upload: <T,>(p: string, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return request<T>("POST", p, fd, true);
  },
};

// ---------------------------------------------------------------- types
export interface EmployeeSummary {
  id: string;
  name: string;
  job_title: string;
  department: string;
  roles: string[];
  profile_note: string;
}

export interface Balance {
  label: string;
  entitlement: number;
  used: number;
  pending_or_booked: number;
  available: number;
}

export interface Me extends EmployeeSummary {
  email: string;
  phone: string;
  manager_id: string | null;
  manager_name: string | null;
  permissions: string[];
  form_categories: string[];
  requires_additional_approval: boolean;
  leave_balance: { balances: Record<string, Balance>; as_of: string } | null;
}

export interface Meta {
  app: string;
  environment: string;
  demo_notice: string;
  llm_mode: "llm" | "deterministic";
  model: string;
  api_key_configured: boolean;
  today: string;
  dev: { show_trace?: boolean; show_token_usage?: boolean; show_timing?: boolean; detailed_logging?: boolean };
}

export interface PreviewRow {
  id: string;
  label: string;
  type: string;
  value: any;
  display: string;
  required: boolean;
  readonly: boolean;
  error: string | null;
  options: { value: string; label: string }[];
}

export interface ConvState {
  stage: string;
  form_id: string | null;
  form_name: string | null;
  rows: PreviewRow[];
  missing_fields: string[];
  pending_field: string | null;
  validation_errors: Record<string, string>;
  application_id: string | null;
  reference: string | null;
  workflow_id: string | null;
  confirmation_status: string;
  submission_status: string;
  approval_required: boolean;
  approval_reasons: string[];
  approver_name: string | null;
  leave_days: number | null;
  balance_after: number | null;
  paused_for_confirmation?: boolean;
}

export interface ChatMessage {
  id: number | string;
  role: "user" | "assistant" | "system";
  content: string;
  meta: any;
  created_at: string;
}

export interface TurnResult {
  message: ChatMessage;
  state: ConvState;
  deduplicated?: boolean;
}

export interface Application {
  id: string;
  reference: string | null;
  employee_id: string;
  employee_name?: string;
  form_id: string;
  form_name: string;
  category: string;
  status: string;
  approval_stage: string;
  approval_required: boolean;
  approval_reasons: string[];
  approver_id: string | null;
  approver_name?: string;
  data: Record<string, any>;
  computed: Record<string, any>;
  destination: string;
  submitted_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  rejection_reason: string;
  conversation_id: string | null;
  workflow_id: string | null;
  events?: { event: string; actor_id: string; actor_name?: string; detail: string; created_at: string }[];
  approvals?: { id: string; approver_id: string; approver_name?: string; status: string; reasons: string[]; comment: string; requested_at: string; decided_at: string | null }[];
  rows?: PreviewRow[];
}

export function newClientId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
