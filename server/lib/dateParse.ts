import { addDays, isISODate, weekday, type ISODate } from "./dates.js";

/**
 * Natural-language date extraction used by field normalisation (and by the demo model).
 * Handles: ISO dates, "15 December", "Dec 15th 2027", "15-17 December", "December 15 to 17",
 * "today", "tomorrow", "day after tomorrow", weekday names ("next Monday", "Friday"),
 * "Monday and Tuesday", "next week", "in 3 days".
 */

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
};
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DAY_RE = "(\\d{1,2})(?:st|nd|rd|th)?";
const YEAR_RE = "(?:,?\\s*(\\d{4}))?";
const SEP_RE = "\\s*(?:-|–|—|to|until|till|through|thru)\\s*";

export interface DateMention {
  date: ISODate;
  index: number;
  length: number;
}
export interface DateExtraction {
  mentions: DateMention[];
  /** Explicit range found ("15 to 17 Dec", "Monday to Wednesday", "next week"). */
  range?: { start: ISODate; end: ISODate };
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function makeDate(year: number, month: number, day: number): ISODate | undefined {
  const iso = `${year}-${pad(month)}-${pad(day)}`;
  if (!isISODate(iso)) return undefined;
  const d = new Date(iso + "T00:00:00Z");
  if (d.getUTCMonth() + 1 !== month) return undefined; // e.g. 31 Feb
  return iso;
}

/** Without an explicit year pick the nearest sensible year: dates more than 60 days in the past roll forward. */
function inferYear(month: number, day: number, today: ISODate, explicit?: string): ISODate | undefined {
  if (explicit) return makeDate(Number(explicit), month, day);
  const y = Number(today.slice(0, 4));
  const candidate = makeDate(y, month, day);
  if (!candidate) return undefined;
  const diff = (Date.parse(candidate) - Date.parse(today)) / 86400000;
  return diff < -60 ? makeDate(y + 1, month, day) : candidate;
}

function nextWeekday(today: ISODate, target: number, strictlyAfter = true): ISODate {
  let d = strictlyAfter ? addDays(today, 1) : today;
  while (weekday(d) !== target) d = addDays(d, 1);
  return d;
}

export function extractDates(text: string, today: ISODate): DateExtraction {
  const src = text.toLowerCase();
  const mentions: DateMention[] = [];
  let range: { start: ISODate; end: ISODate } | undefined;
  const taken: Array<[number, number]> = [];
  const free = (i: number, len: number) => !taken.some(([a, b]) => i < b && i + len > a);
  const take = (i: number, len: number) => taken.push([i, i + len]);
  const push = (date: ISODate | undefined, index: number, length: number) => {
    if (date) mentions.push({ date, index, length });
  };

  // "15-17 December 2026" / "15 to 17 Dec"
  for (const m of src.matchAll(new RegExp(`\\b${DAY_RE}${SEP_RE}${DAY_RE}\\s+(?:of\\s+)?${MONTH_RE}${YEAR_RE}`, "g"))) {
    const month = MONTHS[m[3]];
    const start = inferYear(month, Number(m[1]), today, m[4]);
    const end = inferYear(month, Number(m[2]), today, m[4] ?? start?.slice(0, 4));
    if (start && end) {
      push(start, m.index!, m[0].length);
      push(end, m.index! + 1, 0);
      range ??= { start, end };
      take(m.index!, m[0].length);
    }
  }
  // "December 15-17" / "Dec 15 to 17"
  for (const m of src.matchAll(new RegExp(`\\b${MONTH_RE}\\s+${DAY_RE}${SEP_RE}${DAY_RE}(?!\\s*(?:st|nd|rd|th)?\\s*${MONTH_RE})${YEAR_RE}`, "g"))) {
    if (!free(m.index!, m[0].length)) continue;
    const month = MONTHS[m[1]];
    const start = inferYear(month, Number(m[2]), today, m[4]);
    const end = inferYear(month, Number(m[3]), today, m[4] ?? start?.slice(0, 4));
    if (start && end) {
      push(start, m.index!, m[0].length);
      push(end, m.index! + 1, 0);
      range ??= { start, end };
      take(m.index!, m[0].length);
    }
  }
  // ISO
  for (const m of src.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    if (!free(m.index!, m[0].length)) continue;
    push(makeDate(Number(m[1]), Number(m[2]), Number(m[3])), m.index!, m[0].length);
    take(m.index!, m[0].length);
  }
  // "15 December" / "15th of Dec 2027"
  for (const m of src.matchAll(new RegExp(`\\b${DAY_RE}\\s+(?:of\\s+)?${MONTH_RE}\\b${YEAR_RE}`, "g"))) {
    if (!free(m.index!, m[0].length)) continue;
    push(inferYear(MONTHS[m[2]], Number(m[1]), today, m[3]), m.index!, m[0].length);
    take(m.index!, m[0].length);
  }
  // "December 15" / "Dec 15th, 2027"
  for (const m of src.matchAll(new RegExp(`\\b${MONTH_RE}\\s+${DAY_RE}\\b${YEAR_RE}`, "g"))) {
    if (!free(m.index!, m[0].length)) continue;
    push(inferYear(MONTHS[m[1]], Number(m[2]), today, m[3]), m.index!, m[0].length);
    take(m.index!, m[0].length);
  }
  // dd/mm/yyyy
  for (const m of src.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    if (!free(m.index!, m[0].length)) continue;
    push(makeDate(Number(m[3]), Number(m[2]), Number(m[1])), m.index!, m[0].length);
    take(m.index!, m[0].length);
  }
  // relative words
  const rel: Array<[RegExp, (m: RegExpMatchArray) => ISODate]> = [
    [/\bday after tomorrow\b/g, () => addDays(today, 2)],
    [/\btoday\b/g, () => today],
    [/\btomorrow\b/g, () => addDays(today, 1)],
    [/\bin (\d{1,2}) days?\b/g, (m) => addDays(today, Number(m[1]))],
  ];
  for (const [re, fn] of rel) {
    for (const m of src.matchAll(re)) {
      if (!free(m.index!, m[0].length)) continue;
      push(fn(m), m.index!, m[0].length);
      take(m.index!, m[0].length);
    }
  }
  // "next week" => Mon-Fri of next week
  const nw = /\bnext week\b/.exec(src);
  if (nw && free(nw.index, nw[0].length) && !/\b(mon|tue|wed|thu|fri)/.test(src.slice(nw.index + nw[0].length, nw.index + nw[0].length + 12))) {
    const mon = nextWeekday(today, 1);
    const start = weekday(today) === 1 ? addDays(today, 7) : mon;
    push(start, nw.index, nw[0].length);
    push(addDays(start, 4), nw.index + 1, 0);
    range ??= { start, end: addDays(start, 4) };
    take(nw.index, nw[0].length);
  }
  // weekday names (optionally prefixed by next/this/coming)
  let lastWeekday: ISODate | undefined;
  for (const m of src.matchAll(/\b(?:(next|this|coming)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thur?s?|fri|sat|sun)\b/g)) {
    if (!free(m.index!, m[0].length)) continue;
    const target = WEEKDAYS[m[2]];
    if (target === undefined) continue;
    // A later weekday in the same phrase ("Monday and Tuesday") continues from the previous one.
    const base = lastWeekday ?? today;
    const date = nextWeekday(base, target, true);
    push(date, m.index!, m[0].length);
    lastWeekday = date;
    take(m.index!, m[0].length);
  }

  mentions.sort((a, b) => a.index - b.index || a.length - b.length);
  // de-duplicate identical consecutive dates
  const uniq = mentions.filter((m, i) => i === 0 || m.date !== mentions[i - 1].date || m.index !== mentions[i - 1].index);
  return { mentions: uniq, range };
}

/** Parse a single date (for a date field). Returns undefined when no date is found. */
export function parseSingleDate(text: string, today: ISODate): ISODate | undefined {
  const t = text.trim();
  if (isISODate(t)) return t;
  const ex = extractDates(t, today);
  return ex.mentions[0]?.date;
}

/** Pick a start/end pair from free text. */
export function parseDateRange(text: string, today: ISODate): { start?: ISODate; end?: ISODate } {
  const ex = extractDates(text, today);
  if (ex.range) return ex.range;
  const ds = ex.mentions.map((m) => m.date);
  if (ds.length === 0) return {};
  if (ds.length === 1) return { start: ds[0], end: ds[0] };
  const lower = text.toLowerCase();
  // "Monday and Tuesday" / "Mon to Wed": first and last mention
  if (/\b(and|to|until|till|through|thru|-|–)\b|-|–/.test(lower)) return { start: ds[0], end: ds[ds.length - 1] };
  return { start: ds[0], end: ds[ds.length - 1] };
}

const NUM_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, half: 0.5 };
export function extractDayCount(text: string): number | undefined {
  const m = /\b(\d+(?:\.5)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:working\s+|business\s+)?days?\b/i.exec(text);
  if (!m) return undefined;
  const raw = m[1].toLowerCase();
  return NUM_WORDS[raw] ?? Number(raw);
}
