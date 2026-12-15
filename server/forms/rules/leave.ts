import type { RulePlugin, Issue } from "./types.js";
import { calculateLeaveDays } from "../../services/calendar.js";
import { settingsService } from "../../services/settings.js";
import { employeeService } from "../../services/employees.js";
import { applicationService } from "../../services/applications.js";
import { addDays, diffDays, formatDate, isISODate } from "../../lib/dates.js";

/**
 * Leave policy rules. All thresholds come from the configurable `leave_policy`
 * settings and the holiday calendar, never from the prompt.
 */
export const leavePolicyRule: RulePlugin = ({ fields, employee, today, applicationId, meta }) => {
  const policy = settingsService.get("leave_policy");
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const requiredFields: string[] = [];
  const approvals: Array<{ approver: string; reason: string }> = [];
  const info: Record<string, unknown> = {};
  const computed: Record<string, unknown> = { number_of_days: null };

  const type = typeof fields.leave_type === "string" ? fields.leave_type : undefined;
  const tp = type ? policy.types[type] : undefined;
  if (type && !tp) errors.push({ field: "leave_type", code: "UNKNOWN_TYPE", message: `Leave type "${type}" is not configured in the leave policy.` });

  const start = isISODate(fields.start_date) ? fields.start_date : undefined;
  const end = isISODate(fields.end_date) ? fields.end_date : undefined;

  if (type && tp) {
    const bal = employeeService.balancesSync(employee.id).find((b) => b.leaveType === type);
    info.balance = bal ?? null;
    info.policy = tp;
  }

  if (start && end) {
    if (start > end) {
      errors.push({ field: "end_date", code: "END_BEFORE_START", message: `The end date (${formatDate(end)}) is before the start date (${formatDate(start)}). Which dates did you mean?` });
    } else {
      const calc = calculateLeaveDays(start, end);
      info.calculation = calc;
      computed.number_of_days = calc.workingDays;
      if (calc.workingDays === 0) {
        errors.push({ field: "start_date", code: "NO_WORKING_DAYS", message: `${formatDate(start)}${start !== end ? ` to ${formatDate(end)}` : ""} has no working days (weekend or public holiday), so no leave is needed.` });
      }
      if (calc.calendarDays > policy.maxConsecutiveDays) {
        errors.push({ field: "end_date", code: "TOO_LONG", message: `Leave can be at most ${policy.maxConsecutiveDays} consecutive calendar days.` });
      }
      const allowPast = tp?.allowPastDays ?? 0;
      if (start < addDays(today, -allowPast)) {
        errors.push({
          field: "start_date", code: "PAST_DATE",
          message: allowPast === 0
            ? `${tp?.label ?? "This leave"} can't start in the past (${formatDate(start)}). Please pick a date from today onwards.`
            : `${tp?.label} can be backdated by at most ${allowPast} days; ${formatDate(start)} is ${diffDays(start, today)} days ago.`,
        });
      }
      const clash = applicationService.findConflicts(employee.id, start, end, applicationId);
      if (clash.length) {
        const c = clash[0];
        errors.push({ field: "start_date", code: "OVERLAP", message: `These dates overlap your existing leave ${c.reference} (${formatDate(c.startDate!)} to ${formatDate(c.endDate!)}, ${c.status.replace("_", " ")}).` });
      }
      if (tp && calc.workingDays > 0) {
        if (tp.requiresBalance) {
          const bal = info.balance as { available: number } | null;
          const available = bal?.available ?? 0;
          if (calc.workingDays > available) {
            errors.push({
              field: "leave_type", code: "INSUFFICIENT_BALANCE",
              message: `You have ${available} day${available === 1 ? "" : "s"} of ${tp.label.toLowerCase()} available, but this request needs ${calc.workingDays}. You could shorten the dates, or apply for unpaid leave instead.`,
            });
          }
        }
        if (tp.attachmentRequiredOverDays !== null && calc.workingDays > tp.attachmentRequiredOverDays) requiredFields.push("supporting_attachment");
        if (tp.requiresEmergencyContact || calc.workingDays > policy.emergencyContactRequiredOverDays) requiredFields.push("emergency_contact");
        if (tp.alwaysRequiresApproval) approvals.push({ approver: "manager", reason: `${tp.label} always requires manager approval` });
        else if (!tp.exemptFromThreshold && calc.workingDays > policy.approvalThresholdDays) {
          approvals.push({ approver: "manager", reason: `Leave longer than ${policy.approvalThresholdDays} working days requires manager approval` });
        }
        if (calc.excludedHolidays.length) {
          warnings.push({ field: "number_of_days", code: "HOLIDAYS_EXCLUDED", message: `Public holidays not counted: ${calc.excludedHolidays.map((h) => `${h.name} (${formatDate(h.date)})`).join(", ")}.` });
        }
      }
      const stated = typeof meta.statedDays === "number" ? meta.statedDays : undefined;
      if (stated !== undefined && calc.workingDays > 0 && stated !== calc.workingDays) {
        warnings.push({ field: "number_of_days", code: "DAYS_MISMATCH", message: `You mentioned ${stated} day${stated === 1 ? "" : "s"}, but ${formatDate(start)} to ${formatDate(end)} is ${calc.workingDays} working day${calc.workingDays === 1 ? "" : "s"}. I've used the dates; tell me if they should change.` });
      }
    }
  } else if (tp?.alwaysRequiresApproval) {
    approvals.push({ approver: "manager", reason: `${tp.label} always requires manager approval` });
  }

  return { computed, requiredFields, errors, warnings, approvals, info };
};
