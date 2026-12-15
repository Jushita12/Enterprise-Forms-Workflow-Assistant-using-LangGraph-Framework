"""Natural-language date parsing used by the deterministic extractor.

Handles ISO dates, day-first numeric dates, '15 December', 'Dec 15th',
'15-17 December', 'December 15-17', 'today', 'tomorrow', weekdays
('next Monday'), 'next week', and duration phrases ('for 3 days').
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, timedelta

MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3, "apr": 4, "april": 4,
    "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7, "aug": 8, "august": 8, "sep": 9, "sept": 9,
    "september": 9, "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}
WEEKDAYS = {
    "monday": 0, "mon": 0, "tuesday": 1, "tue": 1, "tues": 1, "wednesday": 2, "wed": 2,
    "thursday": 3, "thu": 3, "thurs": 3, "friday": 4, "fri": 4, "saturday": 5, "sat": 5, "sunday": 6, "sun": 6,
}
_MONTH_RE = r"(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
_WEEKDAY_RE = r"(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|wed|thurs|thu|fri|sat|sun)"
_ORD = r"(?:st|nd|rd|th)?"

NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
                "nine": 9, "ten": 10, "a": 1, "half": 0.5}


@dataclass
class DateMention:
    start: int
    end: int
    value: date


def _infer_year(month: int, day: int, today: date) -> date | None:
    try:
        candidate = date(today.year, month, day)
    except ValueError:
        return None
    if candidate < today - timedelta(days=60):
        try:
            candidate = date(today.year + 1, month, day)
        except ValueError:
            return None
    return candidate


def _safe(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def _next_weekday(today: date, weekday: int, strictly_after: bool = True) -> date:
    delta = (weekday - today.weekday()) % 7
    if delta == 0 and strictly_after:
        delta = 7
    return today + timedelta(days=delta)


def find_dates(text: str, today: date) -> list[DateMention]:
    """Return date mentions in textual order. Ranges such as '15-17 Dec' expand to two mentions."""
    t = text.lower()
    mask = list(t)
    found: list[DateMention] = []

    def take(m: re.Match, values: list[date | None]):
        vals = [v for v in values if v is not None]
        if not vals:
            return
        for i in range(m.start(), m.end()):
            mask[i] = " "
        for idx, v in enumerate(vals):
            found.append(DateMention(m.start() + idx, m.end(), v))

    def scan(pattern: str, handler):
        nonlocal_text = "".join(mask)
        for m in re.finditer(pattern, nonlocal_text):
            take(m, handler(m))

    year_opt = r"(?:,?\s*(\d{4}))?"

    # ISO 2026-12-15
    scan(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b", lambda m: [_safe(int(m[1]), int(m[2]), int(m[3]))])

    # 15-17 December [2026] / 15 to 17 Dec / 15th - 17th Dec
    def day_range_month(m):
        y = int(m[4]) if m[4] else None
        mon = MONTHS[m[3][:3] if m[3][:4] != "sept" else "sep"]
        if y:
            return [_safe(y, mon, int(m[1])), _safe(y, mon, int(m[2]))]
        a = _infer_year(mon, int(m[1]), today)
        b = _infer_year(mon, int(m[2]), today)
        if a and b and b < a:
            b = _safe(a.year, mon, int(m[2]))
        return [a, b]

    scan(rf"\b(\d{{1,2}}){_ORD}\s*(?:-|–|to|until|till|through)\s*(\d{{1,2}}){_ORD}\s+(?:of\s+)?{_MONTH_RE}\b{year_opt}",
         day_range_month)

    # December 15-17 [2026]
    def month_day_range(m):
        y = int(m[4]) if m[4] else None
        mon = MONTHS[m[1][:3]]
        if y:
            return [_safe(y, mon, int(m[2])), _safe(y, mon, int(m[3]))]
        return [_infer_year(mon, int(m[2]), today), _infer_year(mon, int(m[3]), today)]

    scan(rf"\b{_MONTH_RE}\s+(\d{{1,2}}){_ORD}\s*(?:-|–|to|until|till|through)\s*(\d{{1,2}}){_ORD}\b{year_opt}",
         month_day_range)

    # 15 December [2026] / 15th of Dec
    def day_month(m):
        mon = MONTHS[m[2][:3]]
        if m[3]:
            return [_safe(int(m[3]), mon, int(m[1]))]
        return [_infer_year(mon, int(m[1]), today)]

    scan(rf"\b(\d{{1,2}}){_ORD}\s+(?:of\s+)?{_MONTH_RE}\b{year_opt}", day_month)

    # December 15 [2026]
    def month_day(m):
        mon = MONTHS[m[1][:3]]
        if m[3]:
            return [_safe(int(m[3]), mon, int(m[2]))]
        return [_infer_year(mon, int(m[2]), today)]

    scan(rf"\b{_MONTH_RE}\s+(\d{{1,2}}){_ORD}\b{year_opt}", month_day)

    # 15/12/2026, 15/12 (day first)
    def numeric(m):
        d, mo = int(m[1]), int(m[2])
        if m[3]:
            y = int(m[3])
            y = y + 2000 if y < 100 else y
            return [_safe(y, mo, d)]
        return [_infer_year(mo, d, today)]

    scan(r"\b(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\b", numeric)

    # relative words
    scan(r"\bday after tomorrow\b", lambda m: [today + timedelta(days=2)])
    scan(r"\btomorrow\b", lambda m: [today + timedelta(days=1)])
    scan(r"\btoday\b", lambda m: [today])
    scan(r"\byesterday\b", lambda m: [today - timedelta(days=1)])

    # next week -> Monday..Friday of next week
    def next_week(m):
        monday = today + timedelta(days=(7 - today.weekday()))
        return [monday, monday + timedelta(days=4)]

    scan(r"\b(?:the\s+)?(?:whole\s+|entire\s+)?next week\b", next_week)

    # "next Monday and Tuesday": the second weekday follows the first one
    last_weekday: list[date] = []

    def weekday(m):
        wd = WEEKDAYS[m[2]]
        if last_weekday and m[1] is None:
            base = last_weekday[-1]
            d = base + timedelta(days=(wd - base.weekday()) % 7 or 7)
        else:
            d = _next_weekday(today, wd, strictly_after=True)
            if m[1] and m[1].strip() == "next week":
                monday = today + timedelta(days=(7 - today.weekday()))
                d = monday + timedelta(days=wd)
        last_weekday.append(d)
        return [d]

    scan(rf"\b(next week\s+|next\s+|this\s+|coming\s+|on\s+)?{_WEEKDAY_RE}\b", weekday)

    found.sort(key=lambda x: (x.start, x.end))
    return found


def parse_single_date(text: str, today: date) -> date | None:
    found = find_dates(text, today)
    return found[0].value if found else None


def parse_duration_days(text: str) -> float | None:
    """'for 3 days', 'three days', 'half day' -> number of days."""
    t = text.lower()
    m = re.search(r"\bfor\s+(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|a)\s+(?:working\s+|business\s+)?days?\b", t)
    if m:
        raw = m[1]
        return float(raw) if raw[0].isdigit() else float(NUMBER_WORDS[raw])
    return None


def add_working_days(start: date, days: int, weekend_days: list[int], holidays: set[date]) -> date:
    """Return the date on which the Nth working day (counting start) falls."""
    current = start
    counted = 0
    for _ in range(400):
        if current.weekday() not in weekend_days and current not in holidays:
            counted += 1
            if counted >= days:
                return current
        current += timedelta(days=1)
    return current
