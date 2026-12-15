import type { RulePlugin } from "./types.js";
import { leavePolicyRule } from "./leave.js";

/** Named rule plugins that templates can reference in their `rules` array. */
const registry = new Map<string, RulePlugin>([["leave_policy", leavePolicyRule]]);

export function getRule(name: string): RulePlugin | undefined {
  return registry.get(name);
}
export function registerRule(name: string, rule: RulePlugin) {
  registry.set(name, rule);
}
export function listRules(): string[] {
  return [...registry.keys()];
}
export type { Issue, RuleContext, RuleResult, RulePlugin } from "./types.js";
