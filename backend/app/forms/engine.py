"""Generic form engine: conditions, coercion, validation, missing fields, approval and preview.

All of this is plain Python driven by the template. None of it lives in an LLM prompt.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Any

from app.core.dates import find_dates
from app.forms.schema import Condition, FieldDef, FormTemplate

EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
TRUE_WORDS = {"yes", "y", "true", "checked", "agree", "ok", "sure", "1", "on"}
FALSE_WORDS = {"no", "n", "false", "unchecked", "0", "off", "nope"}


# ---------------------------------------------------------------- conditions
def _get_subject(cond: Condition, fields: dict, computed: dict):
    if cond.field:
        return fields.get(cond.field)
    if cond.computed:
        return computed.get(cond.computed)
    return None


def eval_condition(cond: Condition | None, fields: dict, computed: dict) -> bool:
    if cond is None:
        return False
    v = _get_subject(cond, fields, computed)
    if cond.equals is not None:
        return v == cond.equals
    if cond.not_equals is not None:
        return v != cond.not_equals
    if cond.in_ is not None:
        if isinstance(v, list):
            return any(x in cond.in_ for x in v)
        return v in cond.in_
    num = v if isinstance(v, (int, float)) and not isinstance(v, bool) else None
    if cond.gt is not None:
        return num is not None and num > cond.gt
    if cond.gte is not None:
        return num is not None and num >= cond.gte
    if cond.lt is not None:
        return num is not None and num < cond.lt
    if cond.truthy is not None:
        return bool(v) == cond.truthy
    return False


def is_required(f: FieldDef, fields: dict, computed: dict) -> bool:
    return f.required or eval_condition(f.required_if, fields, computed)


def is_applicable(f: FieldDef, fields: dict, computed: dict) -> bool:
    """Conditional fields are only shown when their condition holds (or they already have a value)."""
    if f.required or f.required_if is None:
        return True
    return eval_condition(f.required_if, fields, computed) or fields.get(f.id) not in (None, "", [])


# ---------------------------------------------------------------- options
def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


def match_option(f: FieldDef, text: str, exact_only: bool = False) -> str | None:
    t = _norm(text)
    if not t:
        return None
    for o in f.options:
        if t in {_norm(o.value), _norm(o.label)}:
            return o.value
    for value, aliases in f.option_aliases.items():
        if t in {_norm(a) for a in aliases}:
            return value
    if exact_only:
        return None
    padded = f" {t} "
    # longest labels first so "Standard User" wins over "User"
    candidates = []
    for o in f.options:
        for name in {_norm(o.value), _norm(o.label)}:
            if name and f" {name} " in padded:
                candidates.append((len(name), o.value))
    for value, aliases in f.option_aliases.items():
        for a in aliases:
            na = _norm(a)
            if na and f" {na} " in padded:
                candidates.append((len(na), value))
    if candidates:
        candidates.sort(reverse=True)
        return candidates[0][1]
    return None


def option_label(f: FieldDef, value: Any) -> str:
    for o in f.options:
        if o.value == value:
            return o.label
    return str(value)


# ---------------------------------------------------------------- coercion
def coerce_value(f: FieldDef, raw: Any, today: date) -> tuple[Any, str | None]:
    """Turn raw user input (text or structured) into the field's canonical value."""
    if raw is None:
        return None, None
    if isinstance(raw, str):
        raw = raw.strip()
        if raw == "":
            return None, None
    t = f.type
    if t in ("text", "long_text"):
        return str(raw), None
    if t == "email":
        s = str(raw).strip()
        m = re.search(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", s)
        return (m.group(0), None) if m else (s, "Please enter a valid email address.")
    if t == "number":
        if isinstance(raw, (int, float)) and not isinstance(raw, bool):
            return raw, None
        m = re.search(r"-?\d[\d,]*(?:\.\d+)?", str(raw))
        if not m:
            return None, "Please enter a number."
        num = float(m.group(0).replace(",", ""))
        if re.search(r"\b(\d+(?:\.\d+)?)\s*k\b", str(raw).lower()):
            num *= 1000
        return (int(num) if num.is_integer() else num), None
    if t == "date":
        if isinstance(raw, date):
            return raw.isoformat(), None
        s = str(raw)
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
            try:
                return date.fromisoformat(s).isoformat(), None
            except ValueError:
                return None, "That date does not exist."
        found = find_dates(s, today)
        if not found:
            return None, "I couldn't read that as a date. Try something like \"20 December\"."
        return found[0].value.isoformat(), None
    if t == "date_range":
        if isinstance(raw, dict) and raw.get("start"):
            return {"start": raw["start"], "end": raw.get("end") or raw["start"]}, None
        found = find_dates(str(raw), today)
        if not found:
            return None, "I couldn't read those dates. Try \"20 to 22 January\"."
        start, end = found[0].value, found[-1].value
        return {"start": start.isoformat(), "end": end.isoformat()}, None
    if t in ("dropdown", "radio"):
        v = match_option(f, str(raw))
        if v is None:
            opts = ", ".join(o.label for o in f.options)
            return None, f"Please choose one of: {opts}."
        return v, None
    if t == "multi_select":
        items = raw if isinstance(raw, list) else re.split(r",|;|\band\b", str(raw))
        values = []
        for it in items:
            v = match_option(f, str(it))
            if v and v not in values:
                values.append(v)
        if not values:
            return None, "Please choose at least one of: " + ", ".join(o.label for o in f.options)
        return values, None
    if t == "checkbox":
        if isinstance(raw, bool):
            return raw, None
        s = _norm(str(raw))
        if s in TRUE_WORDS or s.startswith("yes"):
            return True, None
        if s in FALSE_WORDS or s.startswith("no"):
            return False, None
        return None, "Please answer yes or no."
    if t == "file":
        if isinstance(raw, dict) and raw.get("id"):
            return {"id": raw["id"], "name": raw.get("name", "attachment")}, None
        return None, "Please attach the file using the paperclip button."
    return raw, None


# ---------------------------------------------------------------- validation
def validate_field(f: FieldDef, value: Any, fields: dict, today: date) -> str | None:
    if value in (None, "", []):
        return None
    v = f.validation
    if f.type in ("text", "long_text", "email"):
        s = str(value)
        if v.min_length and len(s.strip()) < v.min_length:
            return f"{f.label} needs at least {v.min_length} characters."
        if v.max_length and len(s) > v.max_length:
            return f"{f.label} must be {v.max_length} characters or fewer."
        if f.type == "email" and not EMAIL_RE.match(s):
            return "Please enter a valid email address."
        if v.pattern and not re.fullmatch(v.pattern, s):
            return f"{f.label} has the wrong format" + (f" ({v.pattern_hint})." if v.pattern_hint else ".")
    if f.type == "number":
        if not isinstance(value, (int, float)):
            return f"{f.label} must be a number."
        if v.min is not None and value < v.min:
            return f"{f.label} must be at least {v.min:g}."
        if v.max is not None and value > v.max:
            return f"{f.label} must be at most {v.max:g}."
        if v.integer and float(value) != int(value):
            return f"{f.label} must be a whole number."
    if f.type == "date":
        try:
            d = date.fromisoformat(value)
        except (TypeError, ValueError):
            return f"{f.label} is not a valid date."
        if v.not_past and d < today:
            return f"{f.label} cannot be in the past."
        if v.not_future and d > today:
            return f"{f.label} cannot be in the future."
        if v.max_age_days and d < today - timedelta(days=v.max_age_days):
            return f"{f.label} is more than {v.max_age_days} days ago and can no longer be claimed."
        for key, strict in ((v.after_field, True), (v.on_or_after_field, False)):
            if key and fields.get(key):
                try:
                    other = date.fromisoformat(fields[key])
                except ValueError:
                    continue
                if (strict and d <= other) or (not strict and d < other):
                    return f"{f.label} must be {'after' if strict else 'on or after'} the {key.replace('_', ' ')}."
    if f.type == "date_range":
        try:
            s, e = date.fromisoformat(value["start"]), date.fromisoformat(value["end"])
        except Exception:
            return f"{f.label} is not a valid date range."
        if e < s:
            return f"{f.label}: the end date cannot be before the start date."
    if f.type in ("dropdown", "radio") and f.options:
        if value not in {o.value for o in f.options}:
            return f"{f.label} must be one of: " + ", ".join(o.label for o in f.options)
    return None


def validate_all(tpl: FormTemplate, fields: dict, computed: dict, today: date) -> dict[str, str]:
    errors = {}
    for f in tpl.fields:
        err = validate_field(f, fields.get(f.id), fields, today)
        if err:
            errors[f.id] = err
    return errors


def missing_fields(tpl: FormTemplate, fields: dict, computed: dict) -> list[str]:
    out = []
    for f in tpl.fields:
        if f.readonly or f.computed:
            continue
        if is_required(f, fields, computed) and fields.get(f.id) in (None, "", []):
            out.append(f.id)
    return out


def evaluate_approval(tpl: FormTemplate, fields: dict, computed: dict, employee: dict) -> tuple[bool, list[str]]:
    reasons = []
    if tpl.approval.default_required:
        reasons.append("This form always requires approval")
    for rule in tpl.approval.rules:
        if eval_condition(rule.when, fields, computed):
            reasons.append(rule.reason)
    reasons.extend(computed.get("approval_reasons", []))
    if employee.get("requires_additional_approval"):
        reasons.append("Your profile requires additional approval for all requests")
    dedup = list(dict.fromkeys(reasons))
    return bool(dedup), dedup


def prefill(tpl: FormTemplate, profile: dict, fields: dict) -> dict:
    out = dict(fields)
    for f in tpl.fields:
        if f.source and f.source.startswith("profile."):
            out[f.id] = profile.get(f.source.split(".", 1)[1])  # always from the authenticated profile
        elif f.default is not None and out.get(f.id) in (None, ""):
            out[f.id] = f.default
    return out


def display_value(f: FieldDef, value: Any) -> str:
    if value in (None, "", []):
        return ""
    if f.type in ("dropdown", "radio"):
        return option_label(f, value)
    if f.type == "multi_select":
        return ", ".join(option_label(f, v) for v in value)
    if f.type == "checkbox":
        return "Yes" if value else "No"
    if f.type == "date":
        try:
            return date.fromisoformat(value).strftime("%a, %d %b %Y")
        except ValueError:
            return str(value)
    if f.type == "date_range":
        try:
            s = date.fromisoformat(value["start"]).strftime("%d %b %Y")
            e = date.fromisoformat(value["end"]).strftime("%d %b %Y")
            return f"{s} – {e}"
        except Exception:
            return str(value)
    if f.type == "file":
        return value.get("name", "attachment") if isinstance(value, dict) else str(value)
    if f.type == "number" and isinstance(value, float):
        return f"{int(value):,}" if value.is_integer() else f"{value:,.2f}"
    return str(value)


def build_preview(tpl: FormTemplate, fields: dict, computed: dict, errors: dict) -> list[dict]:
    rows = []
    for f in tpl.fields:
        if not is_applicable(f, fields, computed):
            continue
        value = computed.get(f.computed) if f.computed else fields.get(f.id)
        rows.append({
            "id": f.id,
            "label": f.label,
            "type": f.type,
            "value": value,
            "display": display_value(f, value),
            "required": is_required(f, fields, computed),
            "readonly": f.readonly or bool(f.computed),
            "error": errors.get(f.id),
            "options": [o.model_dump() for o in f.options],
        })
    return rows
