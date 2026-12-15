import { AppError } from "../lib/errors.js";
import { settingsService, type SimulationSettings } from "./settings.js";

export type SimTarget = "submission" | "leave_balance" | "approval" | "profile" | "draft";

const consecutive = new Map<SimTarget, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function applies(sim: SimulationSettings, target: SimTarget): boolean {
  if (!sim.enabled) return false;
  if (sim.failureType === "approval_unavailable") return target === "approval";
  if (sim.failureType === "timeout_after_success") return target === "submission";
  return sim.target === "any" || sim.target === target;
}

/**
 * Wraps a mock backend operation with the failure modes configured in Settings.
 * This lets the harness's retry, idempotency and recovery paths be exercised for real.
 */
export async function simulateBackend<T>(target: SimTarget, op: () => T | Promise<T>): Promise<T> {
  const sim = settingsService.get("simulation");
  if (sim.slowResponseMs > 0) await sleep(sim.slowResponseMs);
  if (!applies(sim, target) || Math.random() >= sim.probability) {
    consecutive.set(target, 0);
    return op();
  }
  const n = consecutive.get(target) ?? 0;
  if (sim.maxConsecutiveFailures > 0 && n >= sim.maxConsecutiveFailures) {
    consecutive.set(target, 0);
    return op();
  }
  consecutive.set(target, n + 1);
  switch (sim.failureType) {
    case "timeout":
      throw new AppError("timeout", `Simulated: ${target} service did not respond in time`);
    case "unavailable":
      throw new AppError("unavailable", `Simulated: ${target} service temporarily unavailable (503)`);
    case "invalid_response":
      throw new AppError("invalid_response", `Simulated: ${target} service returned a malformed response`);
    case "permission_denied":
      throw new AppError("permission", `Simulated: ${target} service denied the request (403)`);
    case "database_failure":
      throw new AppError("database", `Simulated: database write failed for ${target}`);
    case "approval_unavailable":
      throw new AppError("unavailable", "Simulated: approval service unavailable");
    case "timeout_after_success": {
      await op(); // the backend really processed the request...
      throw new AppError("timeout", "Simulated: submission timed out after the backend processed it");
    }
  }
}

export function resetSimulationCounters() {
  consecutive.clear();
}
