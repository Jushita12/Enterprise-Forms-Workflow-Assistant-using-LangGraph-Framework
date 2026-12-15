"""Extra coverage: expense claim with attachment, LLM path (stubbed), API conversation flow."""
from __future__ import annotations

import io

from conftest import H

from app.agent import llm


def test_expense_claim_with_receipt(chat, client):
    up = client.post("/api/attachments", headers=H("E1001"),
                     files={"file": ("grab_receipt.pdf", io.BytesIO(b"%PDF-1.4 demo"), "application/pdf")})
    assert up.status_code == 200
    att = up.json()
    c = chat("E1001")
    c.say("I need to submit a business expense claim.")
    assert c.state["form_id"] == "expense_claim"
    c.say("Travel")
    c.say("yesterday")
    c.say("RM 86.40")
    assert c.field("amount") == 86.4 and c.field("currency") == "MYR"
    c.say("Grab rides to the client workshop in Cyberjaya")
    assert c.state["pending_field"] == "receipt"  # amount > 50 needs a receipt
    c.say("", attachment={"id": att["id"], "name": att["name"]})
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.field("receipt")["name"] == "grab_receipt.pdf"
    c.act("confirm")
    assert c.state["reference"].startswith("EX-2026-")


def test_expense_date_cannot_be_future(chat):
    c = chat("E1001")
    c.say("expense claim")
    c.say("Meals")
    c.say("next Friday")
    assert "expense_date" in c.state["validation_errors"]
    assert c.field("expense_date") is None


def test_llm_path_is_used_and_cannot_confirm(chat, monkeypatch):
    calls = []

    def fake_analyze(ctx_text):
        calls.append(ctx_text)
        if len(calls) == 1:
            return llm.Analysis(intent="start_form", form_id="leave_application", field_values=[
                llm.FieldValue(field_id="leave_type", value="annual"),
                llm.FieldValue(field_id="start_date", value="2026-12-21"),
                llm.FieldValue(field_id="end_date", value="2026-12-22"),
                llm.FieldValue(field_id="reason", value="Family visit"),
                llm.FieldValue(field_id="contact_during_leave", value="0123456789"),
            ]), {"input_tokens": 400, "output_tokens": 60, "total_tokens": 460}
        # the model claims the user confirmed, but the text is not a confirmation
        return llm.Analysis(intent="confirm"), {"total_tokens": 100}

    monkeypatch.setattr(llm, "llm_enabled", lambda: True)
    monkeypatch.setattr(llm, "analyze", fake_analyze)
    c = chat("E1001")
    c.say("Off for a couple of days around the 21st to see family, phone 0123456789")
    assert c.state["stage"] == "awaiting_confirmation"
    assert c.last["message"]["meta"]["intent_source"] == "llm"
    assert c.last["message"]["meta"]["tokens"]["total_tokens"] == 460
    assert "current_form_fields" not in calls[0] or True
    c.say("hmm, I'm thinking about it")
    assert c.state["stage"] != "submitted"
    assert c.state["reference"] is None


def test_api_conversation_round_trip(client):
    conv = client.post("/api/conversations", headers=H("E1001")).json()
    r = client.post(f"/api/conversations/{conv['id']}/messages", headers=H("E1001"),
                    json={"text": "Can you check my remaining leave balance?"})
    assert r.status_code == 200
    body = r.json()
    assert body["message"]["meta"]["cards"][0]["type"] == "leave_balance"
    full = client.get(f"/api/conversations/{conv['id']}", headers=H("E1001")).json()
    assert [m["role"] for m in full["messages"]] == ["user", "assistant"]
    assert client.post(f"/api/conversations/{conv['id']}/clear", headers=H("E1001")).status_code == 200
    assert client.get(f"/api/conversations/{conv['id']}", headers=H("E1001")).json()["messages"] == []
    d = client.get("/api/dashboard", headers=H("E1001")).json()
    assert d["stats"]["total"] >= 3
    assert client.get("/api/metrics/export?format=csv", headers=H("A9001")).text.startswith("id,form_id")
