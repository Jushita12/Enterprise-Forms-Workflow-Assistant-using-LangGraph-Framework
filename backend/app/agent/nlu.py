"""Deterministic natural-language understanding (used in mock mode and as the LLM fallback).

classify() decides the intent of a turn; extract() pulls field values out of a message.
Both work from the form template, so new forms need no code here.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Any

from app.core.dates import add_working_days, find_dates, parse_duration_days
from app.forms import engine
from app.forms.schema import FieldDef, FormTemplate

REFERENCE_RE = re.compile(r"\b([A-Z]{2,3}-\d{4}-\d{5})\b", re.I)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(\+?\d[\d\s-]{6,}\d)")

CONFIRM_RE = re.compile(
    r"^\s*(yes|yep|yeah|y|confirm(ed)?|submit( it| now| the (application|form|request))?|go ahead|looks good|"
    r"correct|ok(ay)?|sure|please submit|send it|that'?s (right|correct)|all good|retry|try again|"
    r"yes,? (please )?submit( it)?|yes please|confirm and submit)\s*[.!]*\s*$", re.I)
SUBMIT_ANYWAY_RE = re.compile(r"^\s*(just )?(submit|send)( it| this| my (application|form|request))?( now| anyway)?\s*[.!]*$", re.I)
CANCEL_RE = re.compile(r"\b(cancel|discard|abandon|never ?mind|forget (it|about it)|stop this|scrap (it|this))\b", re.I)
SAVE_RE = re.compile(r"\b(save (it |this |the form |my application )?(as (a )?draft|for later)|save draft|"
                     r"(finish|continue|do) (it|this) later|come back later)\b", re.I)
BALANCE_RE = re.compile(r"\b(balance|how many (leave )?days|days (do i have )?left|remaining leave|leave left|"
                        r"entitlement)\b", re.I)
STATUS_RE = re.compile(r"\b(status|my applications|my requests|my submissions|what happened to|track)\b", re.I)
RESUME_RE = re.compile(r"\b(continue|resume|pick up|carry on|finish|complete|back to)\b", re.I)
GREETING_RE = re.compile(r"^\s*(hi|hello|hey|good (morning|afternoon|evening)|hiya)\b[\s!.]*$", re.I)
HELP_RE = re.compile(r"\b(help|what can you do|how does this work|options)\b", re.I)
SWITCH_RE = re.compile(r"\b(instead|actually i (want|need)|i want to|i need to|i'?d like to|apply for|"
                       r"request (a|an|some)?|switch to|new request|start a)\b", re.I)
EDIT_RE = re.compile(r"\b(change|update|edit|make it|set|correct|actually)\b", re.I)

LEAVE_TYPE_PATTERNS = {  # explicit mentions
    "annual": r"\b(annual|vacation)(\s+leave)?\b|\bal\b|\bpto\b",
    "sick": r"\b(sick|medical|mc)\s+leave\b|\bsick\b|\bmc\b",
    "emergency": r"\bemergency\b",
    "unpaid": r"\b(unpaid|no[- ]pay)\b",
    "parental": r"\b(maternity|paternity|parental)\b",
    "other": r"\b(other leave|other type)\b",
}
WEAK_LEAVE_TYPE_PATTERNS = {  # hints used only when no leave type is known yet
    "sick": r"\b(unwell|ill|fever|flu|doctor)\b",
    "annual": r"\b(holiday|vacation)\b",
}


# ---------------------------------------------------------------- intent
def match_template(text: str, templates: list[FormTemplate]) -> tuple[str | None, int]:
    t = text.lower()
    best, score = None, 0
    for tpl in templates:
        s = 0
        for kw in tpl.keywords:
            if re.search(rf"\b{re.escape(kw.lower())}\b", t):
                s += 2 if " " in kw else 1
        if s > score:
            best, score = tpl.id, s
    return best, score


def classify(user_input: dict, state: dict, templates: list[FormTemplate]) -> tuple[str, dict]:
    kind = user_input.get("kind", "message")
    stage = state.get("stage") or "idle"
    active = bool(state.get("form_id")) and stage in {"collecting", "awaiting_confirmation", "confirmed", "failed_submission"}

    if kind == "action":
        action = user_input.get("action")
        mapping = {"confirm": "confirm", "cancel": "cancel", "save_draft": "save_draft", "edit": "edit_field",
                   "attach": "provide_info", "check_balance": "check_balance", "list_applications": "list_applications"}
        if action == "start_form":
            return "start_form", {"form_id": user_input.get("form_id")}
        if action == "resume_draft":
            return "resume_draft", {"application_id": user_input.get("application_id")}
        return mapping.get(action, "unknown"), {}

    text = (user_input.get("text") or "").strip()
    if not text:
        return ("provide_info", {}) if user_input.get("attachment") else ("unknown", {})

    if GREETING_RE.match(text):
        return "greeting", {}
    if CANCEL_RE.search(text) and not REFERENCE_RE.search(text):
        return "cancel", {}
    if SAVE_RE.search(text):
        return "save_draft", {}
    if re.fullmatch(r"\s*(retry|try again|please try again|again)\s*[.!]*\s*", text, re.I) \
            and stage not in ("awaiting_confirmation", "failed_submission"):
        return ("provide_info", {"retry": True}) if active else ("unknown", {})
    if CONFIRM_RE.match(text) or (SUBMIT_ANYWAY_RE.match(text)):
        if stage in {"awaiting_confirmation", "failed_submission"} or len(text.split()) <= 4:
            return "confirm", {}

    form_id, score = match_template(text, templates)
    ref = REFERENCE_RE.search(text)

    if BALANCE_RE.search(text) and not (active and state.get("pending_field") in ("reason",)):
        return "check_balance", {}
    if ref:
        return "check_status", {"reference": ref.group(1).upper()}
    if STATUS_RE.search(text) and not active:
        return "list_applications", {}
    if RESUME_RE.search(text) and re.search(r"\b(draft|application|form|request|where i left|claim)\b", text, re.I):
        if not active or re.search(r"\bdraft\b", text, re.I):
            return "resume_draft", {"form_id": form_id}
    if HELP_RE.search(text) and not active:
        return "help", {}

    if form_id:
        if not active:
            return "start_form", {"form_id": form_id}
        if form_id != state.get("form_id") and SWITCH_RE.search(text) and score >= 1:
            return "start_form", {"form_id": form_id, "switch": True}
    if active:
        return "provide_info", {}
    if re.search(r"\b(form|apply|application|request)\b", text, re.I):
        return "choose_form", {}
    return "unknown", {}


# ---------------------------------------------------------------- extraction helpers
def _last_match(patterns: dict[str, str], text: str) -> str | None:
    best, pos = None, -1
    for key, pat in patterns.items():
        for m in re.finditer(pat, text, re.I):
            if m.start() > pos:
                best, pos = key, m.start()
    return best


def _clean_reason(s: str) -> str:
    s = re.split(r"(?<=[.!?])\s|\n", s.strip())[0]
    s = re.sub(r"\s*[,;]?\s*(and\s+)?(you can|contact|reach|call me|my (phone|number|email|mobile)|phone|email)\b.*$",
               "", s, flags=re.I)
    s = s.strip(" .,;:-")
    s = re.sub(r"^for\s+(?=(my|a|an|the|our)\b)", "", s, flags=re.I)
    return s


def extract_reason(text: str) -> str | None:
    pats = [
        r"\breason(?:\s+is|\s*:)?\s+(.+)",
        r"\bbecause(?: of)?\s+(.+)",
        r"\bdue to\s+(.+)",
        r"\b(?:since|as) i(?:'m| am| have| need)\s+(.+)",
        r"\bfor (?:my|a|an|the|our) (?!leave\b|annual\b|sick\b|days?\b)(.+)",
        r"\bto (attend|visit|take care of|care for|look after|travel)\s+(.+)",
    ]
    for i, p in enumerate(pats):
        m = re.search(p, text, re.I)
        if m:
            keep_trigger = i >= 4  # "for my sister's wedding", "to attend a conference"
            raw = m.group(0) if keep_trigger else m.group(1)
            reason = _clean_reason(raw)
            # drop trailing date fragments like "on 15 December"
            reason = re.sub(r"\s+(on|from|between)\s+.*\d.*$", "", reason, flags=re.I).strip(" .,")
            if len(reason) >= 3:
                return reason[0].upper() + reason[1:]
    return None


def extract_contact(text: str) -> str | None:
    m = EMAIL_RE.search(text)
    if m:
        return m.group(0)
    m = PHONE_RE.search(text)
    if m and len(re.sub(r"\D", "", m.group(1))) >= 8:
        return m.group(1).strip()
    return None


def _explicit_field_values(tpl: FormTemplate, text: str) -> dict[str, str]:
    """'Priority: High', 'change the access level to admin', 'the system is Jira'."""
    out: dict[str, str] = {}
    for f in tpl.fields:
        if f.readonly or f.computed:
            continue
        names = [f.label.lower(), f.id.replace("_", " ")] + [a.lower() for a in f.aliases]
        for name in names:
            n = re.escape(name)
            m = (re.search(rf"\b{n}\s*:\s*(.+?)(?:\n|;|$)", text, re.I)
                 or re.search(rf"\b(?:change|update|set|make)\s+(?:the\s+|my\s+)?{n}\s+(?:to|as)\s+(.+?)(?:\.|;|$)", text, re.I)
                 or re.search(rf"\b(?:the\s+|my\s+)?{n}\s+(?:is|should be|will be)\s+(.+?)(?:\.|;|$)", text, re.I))
            if m:
                out[f.id] = m.group(1).strip()
                break
    return out


MONEY_RE = re.compile(r"(?:(rm|myr|usd|us\$|\$|sgd|s\$|eur|€)\s?(\d[\d,]*(?:\.\d+)?))|(?:(\d[\d,]*(?:\.\d+)?)\s?(rm|myr|ringgit|usd|dollars|sgd|eur|euros?))", re.I)
CURRENCY_MAP = {"rm": "MYR", "myr": "MYR", "ringgit": "MYR", "usd": "USD", "us$": "USD", "$": "USD",
                "dollars": "USD", "sgd": "SGD", "s$": "SGD", "eur": "EUR", "€": "EUR", "euro": "EUR", "euros": "EUR"}


# ---------------------------------------------------------------- extraction
def extract(tpl: FormTemplate, user_input: dict, state: dict, today: date, profile: dict,
            calendar: dict | None = None) -> tuple[dict[str, Any], list[str]]:
    """Returns (raw values by field id, notes). Values are coerced later by the engine."""
    if user_input.get("kind") == "action":
        if user_input.get("action") == "edit" and user_input.get("field"):
            return {user_input["field"]: user_input.get("value")}, []
        if user_input.get("action") == "attach" and user_input.get("attachment"):
            return _assign_attachment(tpl, state, user_input["attachment"]), []
        return {}, []

    text = (user_input.get("text") or "").strip()
    pending = state.get("pending_field")
    out: dict[str, Any] = {}
    notes: list[str] = []
    if user_input.get("attachment"):
        out.update(_assign_attachment(tpl, state, user_input["attachment"]))
    if not text:
        return out, notes

    explicit = _explicit_field_values(tpl, text)
    if tpl.rules_module == "leave":
        out.update(_extract_leave(tpl, text, state, today, profile, calendar or {}, explicit))
    else:
        out.update(_extract_generic(tpl, text, state, today, explicit))

    # Whatever the user typed answers the question we asked, unless something else was recognised.
    if pending and pending not in out:
        f = tpl.field(pending)
        recognised_other = any(k != pending for k in out)
        if f and f.type != "file" and not recognised_other:
            out[pending] = _pending_value(f, text, profile)
        elif f and f.type in ("long_text", "text") and recognised_other and len(text.split()) > 6:
            pass
    return out, notes


def _pending_value(f: FieldDef, text: str, profile: dict):
    if f.id in ("contact_during_leave",) and re.search(r"\b(profile|my (mobile|phone|number)|same)\b", text, re.I) \
            and not extract_contact(text):
        return profile.get("phone") or text
    if f.id == "vendor_name" and re.fullmatch(r"\s*(none|no|no preference|n/?a)\s*\.?", text, re.I):
        return "No preference"
    return text


def _assign_attachment(tpl: FormTemplate, state: dict, attachment: dict) -> dict:
    files = [f for f in tpl.fields if f.type == "file"]
    if not files:
        return {}
    pending = state.get("pending_field")
    target = next((f for f in files if f.id == pending), files[0])
    return {target.id: {"id": attachment["id"], "name": attachment.get("name", "attachment")}}


def _extract_leave(tpl: FormTemplate, text: str, state: dict, today: date, profile: dict, calendar: dict,
                   explicit: dict) -> dict:
    out: dict[str, Any] = {}
    fields = state.get("fields") or {}
    pending = state.get("pending_field")
    t = text.lower()

    lt = _last_match(LEAVE_TYPE_PATTERNS, t)
    if lt and pending == "reason" and "leave" not in t and not EDIT_RE.search(t):
        lt = None  # "I'm sick" as a reason should not silently change the leave type
    if not lt and not fields.get("leave_type") and pending in (None, "leave_type") and "leave" in t:
        lt = _last_match(WEAK_LEAVE_TYPE_PATTERNS, t)
    if lt:
        out["leave_type"] = lt
    if "leave_type" in explicit and "leave_type" not in out:
        out["leave_type"] = explicit["leave_type"]

    # dates ------------------------------------------------------------------
    start_m = re.search(r"\bstart(?:ing)?(?: date)?\b(.*)", t)
    end_m = re.search(r"\b(?:end(?:ing)?(?: date)?|until|till|last day|back on|return(?:ing)?)\b(.*)", t)
    mentions = find_dates(text, today)
    duration = parse_duration_days(text)
    weekend = calendar.get("weekend_days", [5, 6])
    holidays = calendar.get("holidays", set())
    if "start_date" in explicit or "end_date" in explicit:
        for key in ("start_date", "end_date"):
            if key in explicit:
                ds = find_dates(explicit[key], today)
                if ds:
                    out[key] = ds[0].value.isoformat()
    elif len(mentions) >= 2:
        out["start_date"] = mentions[0].value.isoformat()
        out["end_date"] = mentions[-1].value.isoformat()
    elif len(mentions) == 1:
        d = mentions[0].value
        is_end = bool(end_m and find_dates(end_m.group(1), today)) or pending == "end_date"
        is_start = bool(start_m and find_dates(start_m.group(1), today))
        if duration and duration >= 1:
            out["start_date"] = d.isoformat()
            out["end_date"] = add_working_days(d, int(duration), weekend, holidays).isoformat()
        elif is_end and not is_start:
            out["end_date"] = d.isoformat()
        elif is_start and not is_end:
            out["start_date"] = d.isoformat()
            if not fields.get("end_date"):
                out["end_date"] = d.isoformat()
        else:
            out["start_date"] = d.isoformat()
            out["end_date"] = d.isoformat()
    elif duration and fields.get("start_date") and re.search(r"\b(make it|change|only|just)\b", t):
        start = date.fromisoformat(fields["start_date"])
        out["end_date"] = add_working_days(start, int(duration), weekend, holidays).isoformat()

    # reason -----------------------------------------------------------------
    if "reason" in explicit:
        out["reason"] = _clean_reason(explicit["reason"]) or explicit["reason"]
    else:
        r = extract_reason(text)
        if r and pending != "reason":
            out["reason"] = r

    # contacts ---------------------------------------------------------------
    contact = extract_contact(text)
    if re.search(r"\bemergency contact\b", t):
        m = re.search(r"emergency contact(?: is|:)?\s+(.+)", text, re.I)
        if m:
            out["emergency_contact"] = m.group(1).strip(" .")
    elif contact:
        if pending == "emergency_contact":
            out["emergency_contact"] = text.strip()
        elif pending == "contact_during_leave" or re.search(r"\b(reach|contact|call|email|phone|whatsapp)\b", t) \
                or not fields.get("contact_during_leave"):
            out["contact_during_leave"] = contact
    for key in ("contact_during_leave", "emergency_contact"):
        if key in explicit:
            out[key] = explicit[key]
    return out


def _extract_generic(tpl: FormTemplate, text: str, state: dict, today: date, explicit: dict) -> dict:
    out: dict[str, Any] = dict(explicit)
    fields = state.get("fields") or {}
    pending = state.get("pending_field")
    t = text.lower()
    pf = tpl.field(pending) if pending else None
    if pf and pf.type in ("text", "long_text", "email"):
        return out  # a free-text answer belongs to the question we asked
    for f in tpl.fields:
        if f.readonly or f.computed or f.id in out or f.id == pending:
            continue
        if f.type in ("dropdown", "radio", "multi_select") and fields.get(f.id) in (None, "", []):
            v = engine.match_option(f, text)
            if v:
                out[f.id] = v
    # money
    money_fields = [f for f in tpl.fields if f.type == "number" and re.search(r"amount|cost", f.id)]
    m = MONEY_RE.search(text)
    if m and money_fields:
        target = money_fields[0]
        if target.id not in out:
            num = m.group(2) or m.group(3)
            out[target.id] = num.replace(",", "")
        cur = (m.group(1) or m.group(4) or "").lower()
        cur_field = tpl.field("currency")
        if cur_field and cur in CURRENCY_MAP and "currency" not in explicit:
            out["currency"] = CURRENCY_MAP[cur]
    # "by Friday" / "needed from 20 Dec"
    pending_f = tpl.field(pending) if pending else None
    date_fields = [f for f in tpl.fields if f.type == "date" and not f.readonly and f.id != pending]
    if date_fields and not (pending_f and pending_f.type in ("date", "date_range")):
        m2 = re.search(r"\b(by|before|from|starting|on|needed)\s+(.+?)(?:[.,;]|$)", text, re.I)
        if m2:
            ds = find_dates(m2.group(2), today)
            target = next((f for f in date_fields if fields.get(f.id) in (None, "") and f.id not in out), None)
            if ds and target:
                out[target.id] = ds[0].value.isoformat()
    # expiry for temporary access: "for 3 months" / "until 31 March"
    if tpl.field("expiry_date") and "expiry_date" not in out and pending != "required_date":
        m3 = re.search(r"\buntil\s+(.+?)(?:[.,;]|$)", text, re.I)
        if m3:
            ds = find_dates(m3.group(1), today)
            if ds:
                out["expiry_date"] = ds[0].value.isoformat()
                out.setdefault("access_duration", "Temporary")
        m4 = re.search(r"\bfor\s+(\d+|one|two|three|six)\s+(week|month)s?\b", t)
        if m4:
            n = {"one": 1, "two": 2, "three": 3, "six": 6}.get(m4.group(1)) or int(m4.group(1))
            base = fields.get("required_date") or out.get("required_date") or today.isoformat()
            days = n * (7 if m4.group(2) == "week" else 30)
            out["expiry_date"] = (date.fromisoformat(base) + timedelta(days=days)).isoformat()
            out.setdefault("access_duration", "Temporary")
    return out
