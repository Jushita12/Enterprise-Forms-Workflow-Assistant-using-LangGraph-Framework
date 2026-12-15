export class ApiError extends Error {
  constructor(public status: number, public kind: string, message: string) {
    super(message);
  }
}

let employeeId: string | null = null;
try {
  employeeId = localStorage.getItem("efa.employee");
} catch {
  employeeId = null;
}

export function setEmployeeId(id: string) {
  employeeId = id;
  try {
    localStorage.setItem("efa.employee", id);
  } catch {
    /* storage unavailable */
  }
}
export function getEmployeeId() {
  return employeeId;
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(employeeId ? { "x-employee-id": employeeId } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, data?.error?.kind ?? "error", data?.error?.message ?? res.statusText);
  return data as T;
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
