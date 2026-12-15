/** Date helpers working on ISO calendar dates (YYYY-MM-DD) with no timezone drift. */
export type ISODate = string;

export const isISODate = (s: unknown): s is ISODate =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));

export function toUTC(d: ISODate): Date {
  return new Date(d + "T00:00:00Z");
}
export function fromUTC(d: Date): ISODate {
  return d.toISOString().slice(0, 10);
}
export function addDays(d: ISODate, n: number): ISODate {
  const x = toUTC(d);
  x.setUTCDate(x.getUTCDate() + n);
  return fromUTC(x);
}
export function diffDays(a: ISODate, b: ISODate): number {
  return Math.round((toUTC(b).getTime() - toUTC(a).getTime()) / 86400000);
}
export function weekday(d: ISODate): number {
  return toUTC(d).getUTCDay();
}
export function eachDay(start: ISODate, end: ISODate): ISODate[] {
  const out: ISODate[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}
export function rangesOverlap(aStart: ISODate, aEnd: ISODate, bStart: ISODate, bEnd: ISODate): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}
const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
export function formatDate(d: ISODate): string {
  const x = toUTC(d);
  const wd = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][x.getUTCDay()];
  return `${wd} ${x.getUTCDate()} ${MONTHS[x.getUTCMonth()].slice(0, 3)} ${x.getUTCFullYear()}`;
}
