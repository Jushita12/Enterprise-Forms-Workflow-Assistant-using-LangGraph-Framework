/** Error taxonomy used by services, the tool harness and the API layer. */
export type ErrorKind =
  | "validation"
  | "permission"
  | "not_found"
  | "conflict"
  | "timeout"
  | "unavailable"
  | "invalid_response"
  | "database"
  | "internal";

export class AppError extends Error {
  constructor(
    public kind: ErrorKind,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
  /** Transient errors may be retried by the harness. */
  get retryable(): boolean {
    return this.kind === "timeout" || this.kind === "unavailable" || this.kind === "invalid_response" || this.kind === "database";
  }
  get httpStatus(): number {
    switch (this.kind) {
      case "validation": return 400;
      case "permission": return 403;
      case "not_found": return 404;
      case "conflict": return 409;
      case "timeout": return 504;
      case "unavailable": return 503;
      default: return 500;
    }
  }
}

export const validationError = (msg: string, details?: unknown) => new AppError("validation", msg, details);
export const permissionError = (msg: string) => new AppError("permission", msg);
export const notFound = (msg: string) => new AppError("not_found", msg);
export const conflict = (msg: string, details?: unknown) => new AppError("conflict", msg, details);

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new AppError("internal", msg);
}
