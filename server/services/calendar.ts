import { eachDay, weekday, type ISODate } from "../lib/dates.js";
import { settingsService } from "./settings.js";

export interface LeaveDayCalculation {
  startDate: ISODate;
  endDate: ISODate;
  calendarDays: number;
  workingDays: number;
  excludedWeekends: ISODate[];
  excludedHolidays: Array<{ date: ISODate; name: string }>;
}

/** Working-day calculation driven by the configurable leave policy and holiday calendar. */
export function calculateLeaveDays(startDate: ISODate, endDate: ISODate): LeaveDayCalculation {
  const policy = settingsService.get("leave_policy");
  const holidays = settingsService.get("holidays");
  const holidayMap = new Map(holidays.map((h) => [h.date, h.name]));
  const days = startDate <= endDate ? eachDay(startDate, endDate) : [];
  const excludedWeekends: ISODate[] = [];
  const excludedHolidays: Array<{ date: ISODate; name: string }> = [];
  let working = 0;
  for (const d of days) {
    if (policy.excludeWeekends && policy.weekendDays.includes(weekday(d))) {
      excludedWeekends.push(d);
      continue;
    }
    if (policy.excludePublicHolidays && holidayMap.has(d)) {
      excludedHolidays.push({ date: d, name: holidayMap.get(d)! });
      continue;
    }
    working++;
  }
  return { startDate, endDate, calendarDays: days.length, workingDays: working, excludedWeekends, excludedHolidays };
}
