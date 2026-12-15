"""Functional tests 1-12: leave and business form behaviour."""
from __future__ import annotations

from app.core import clock
from app.services.calendar import calculate_working_days
from datetime import date


def test_01_leave_in_one_message(chat):
    c = chat("E1001")
    c.say("I want to apply for annual leave next Monday and Tuesday because I'm moving house. "
          "You can reach me on 012-345 6789")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.field("leave_type") == "annual"
    assert c.field("start_date") == "2026-12-14"
    assert c.field("end_date") == "2026-12-15"
    assert c.state["leave_days"] == 2
    assert "Shall I submit" in c.text
    c.act("confirm")
    assert c.state["stage"] == "submitted"
    assert c.state["reference"].startswith("LV-2026-")


def test_02_leave_over_several_messages(chat):
    c = chat("E1001")
    c.say("I want to apply for leave.")
    assert "What type of leave" in c.text
    c.say("Annual leave.")
    assert "What dates" in c.text
    c.say("15 December to 17 December.")
    assert "reason" in c.text.lower()
    c.say("My sister's wedding")
    assert "reach you" in c.text
    c.say("+60 12-345 6789")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.field("reason") == "My sister's wedding"
    assert c.state["leave_days"] == 3
    # earlier answers were never asked again
    assert c.field("leave_type") == "annual"


def test_03_detect_missing_information(chat):
    c = chat("E1001")
    c.say("I'd like to apply for leave")
    missing = set(c.state["missing_fields"])
    assert {"leave_type", "start_date", "end_date", "reason", "contact_during_leave"} <= missing
    assert c.state["pending_field"] == "leave_type"
    c.say("sick leave tomorrow")
    assert "leave_type" not in c.state["missing_fields"]
    assert "reason" in c.state["missing_fields"]


def test_04_correct_previously_entered_dates(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: family errands, contact 0123456789")
    assert c.state["leave_days"] == 2
    c.say("Actually change the end date to 18 December")
    assert c.field("start_date") == "2026-12-14"
    assert c.field("end_date") == "2026-12-18"
    assert c.state["leave_days"] == 5
    c.say("Make it 21 Dec to 22 Dec instead")
    assert (c.field("start_date"), c.field("end_date")) == ("2026-12-21", "2026-12-22")
    assert c.state["stage"] == "awaiting_confirmation"


def test_05_change_leave_type(chat):
    c = chat("E1001")
    c.say("annual leave on 14 Dec because of a medical appointment, contact 0123456789")
    assert c.field("leave_type") == "annual"
    c.say("Sorry, make it sick leave")
    assert c.field("leave_type") == "sick"
    # contradictory information in one message: the last statement wins
    c.say("change it to annual leave, no wait, emergency leave")
    assert c.field("leave_type") == "emergency"


def test_06_calculate_leave_days(chat):
    # 21-29 Dec 2026: Christmas (25th, Friday) and the weekend are excluded
    out = calculate_working_days(date(2026, 12, 21), date(2026, 12, 29))
    assert out["working_days"] == 6
    assert out["holidays"][0]["name"] == "Christmas Day"
    c = chat("E1001")
    c.say("annual leave from 24 Dec to 28 Dec for a trip home, contact 0123456789")
    assert c.state["leave_days"] == 2


def test_07_insufficient_leave_balance(chat):
    c = chat("E1002")  # Ben has 1 annual day left
    c.say("I need annual leave from 21 Dec to 23 Dec for a family trip, reach me on 013-2224410")
    assert c.state["stage"] == "collecting"
    assert "only have 1 day of Annual Leave" in c.text
    assert "number_of_days" in c.state["validation_errors"]
    c.act("confirm")
    assert c.state["stage"] == "collecting"
    assert c.state["reference"] is None
    c.say("Switch to Unpaid Leave")
    assert c.state["stage"] == "awaiting_confirmation"


def test_08_overlapping_leave_detected(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    c.act("confirm")
    ref = c.state["reference"]
    c2 = chat("E1001")
    c2.say("annual leave on 15 Dec for a dentist visit, contact 0123456789")
    assert c2.state["stage"] == "collecting"
    assert ref in c2.text and "overlap" in c2.text


def test_09_it_access_request(chat):
    c = chat("E1001")
    c.say("I need standard user access to Jira")
    assert c.field("system") == "Jira"
    assert c.field("access_level") == "Standard User"
    c.say("I'm joining the payments squad and need to manage sprint tickets")
    c.say("from 14 December")
    c.say("permanent")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.state["approval_required"] is False
    c.act("confirm")
    assert c.state["reference"].startswith("IT-2026-")
    assert c.state["stage"] == "submitted"


def test_10_general_business_request(chat):
    c = chat("E1001")
    c.say("I want to raise a general business request")
    assert c.state["form_id"] == "general_business_request"
    c.say("Standing desks for the QA team")
    c.say("Facilities")
    c.say("Four height-adjustable desks for the QA corner on level 3")
    c.say("Reduces back strain reported in the last wellbeing survey")
    c.say("Medium")
    c.say("by 15 January")
    assert c.state["stage"] == "awaiting_confirmation", c.text
    c.act("confirm")
    assert c.state["reference"].startswith("BR-2026-")


def test_11_conditional_questions(chat):
    c = chat("E1001")
    c.say("I need administrator access to the AWS Production Console")
    c.say("To manage the deployment pipelines for the payments service")
    assert c.state["pending_field"] == "admin_justification"
    c.say("I must rotate IAM credentials and edit VPC settings, which a standard account cannot do")
    c.say("from 14 December")
    c.say("temporary")
    assert c.state["pending_field"] == "expiry_date"
    c.say("until 31 March 2027")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.state["approval_required"] is True
    assert any("Administrative" in r for r in c.state["approval_reasons"])
    assert any("sensitive" in r for r in c.state["approval_reasons"])

    b = chat("E1001")
    b.say("I want to raise a business request")
    b.say("New laptops for interns")
    b.say("Procurement")
    b.say("Three laptops for the January intern cohort")
    b.say("Interns start on 4 January and need machines")
    b.say("High")
    assert b.state["pending_field"] == "priority_explanation"
    b.say("Orders take three weeks so we must order now")
    b.say("by 31 December")
    assert b.state["pending_field"] == "estimated_cost"
    b.say("RM 12,000")
    assert b.state["pending_field"] == "vendor_name"
    b.say("none")
    assert b.state["stage"] == "awaiting_confirmation"
    assert b.field("estimated_cost") == 12000


def test_12_edit_completed_form_before_confirmation(chat):
    c = chat("E1001")
    c.say("annual leave 14 Dec to 15 Dec, reason: errands, contact 0123456789")
    assert c.state["stage"] == "awaiting_confirmation"
    c.act("edit", field="reason", value="Moving to a new apartment")
    assert c.field("reason") == "Moving to a new apartment"
    assert c.state["stage"] == "awaiting_confirmation"
    # invalid edit is rejected and the latest valid value is kept
    c.act("edit", field="end_date", value="2026-12-10")
    assert c.field("end_date") == "2026-12-15"
    assert "end_date" in c.state["validation_errors"]
    c.act("edit", field="end_date", value="2026-12-16")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.state["leave_days"] == 3
    c.act("confirm")
    assert c.state["stage"] == "submitted"
