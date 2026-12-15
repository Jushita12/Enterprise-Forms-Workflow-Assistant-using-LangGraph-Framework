"""Working-day calculation driven by the configurable leave policy and holiday calendar."""
from __future__ import annotations

from datetime import date, timedelta

from app.core import settings_store


def holiday_map() -> dict[date, str]:
    cal = settings_store.get("holidays") or {}
    out = {}
    for h in cal.get("holidays", []):
        try:
            out[date.fromisoformat(h["date"])] = h.get("name", "Public holiday")
        except (KeyError, ValueError):
            continue
    return out


def calculate_working_days(start: date, end: date) -> dict:
    policy = settings_store.get("leave_policy") or {}
    weekend = set(policy.get("weekend_days", [5, 6]))
    use_holidays = policy.get("exclude_public_holidays", True)
    holidays = holiday_map() if use_holidays else {}
    if end < start:
        return {"working_days": 0, "calendar_days": 0, "weekend_days": [], "holidays": []}
    days, skipped_weekend, skipped_holidays = 0, [], []
    cur = start
    while cur <= end:
        if cur.weekday() in weekend:
            skipped_weekend.append(cur.isoformat())
        elif cur in holidays:
            skipped_holidays.append({"date": cur.isoformat(), "name": holidays[cur]})
        else:
            days += 1
        cur += timedelta(days=1)
    return {
        "working_days": days,
        "calendar_days": (end - start).days + 1,
        "weekend_days": skipped_weekend,
        "holidays": skipped_holidays,
    }
