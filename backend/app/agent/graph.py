"""Conversation graph definition.

receive_input -> load_employee_context -> classify_intent --+--> select_workflow -> load_template
                                                            |        -> extract_slots -> validate_fields
                                                            |        -> check_business_rules -> detect_missing
                                                            |        -> ask_followup | generate_preview
                                                            +--> backend_info
                                                            +--> confirmation_gate -> submit -> request_approval
respond -> (human_confirmation interrupt -> receive_input) | END
Errors from any tool-using node route to handle_error.
"""
from __future__ import annotations

from langgraph.graph import END, START, StateGraph

from app.agent import nodes as n
from app.agent.state import AgentState


def build_conversation_graph() -> StateGraph:
    g = StateGraph(AgentState)
    g.add_node("receive_input", n.receive_input)
    g.add_node("load_employee_context", n.load_employee_context)
    g.add_node("classify_intent", n.classify_intent)
    g.add_node("select_workflow", n.select_workflow)
    g.add_node("load_template", n.load_template)
    g.add_node("extract_slots", n.extract_slots)
    g.add_node("validate_fields", n.validate_fields)
    g.add_node("check_business_rules", n.check_business_rules)
    g.add_node("detect_missing", n.detect_missing)
    g.add_node("ask_followup", n.ask_followup)
    g.add_node("backend_info", n.backend_info)
    g.add_node("generate_preview", n.generate_preview)
    g.add_node("human_confirmation", n.human_confirmation, destinations=("receive_input",))
    g.add_node("confirmation_gate", n.confirmation_gate)
    g.add_node("submit", n.submit)
    g.add_node("request_approval", n.request_approval)
    g.add_node("handle_error", n.handle_error)
    g.add_node("respond", n.respond)

    g.add_edge(START, "receive_input")
    g.add_edge("receive_input", "load_employee_context")
    g.add_conditional_edges("load_employee_context", n.route_after_context, ["classify_intent", "handle_error"])
    g.add_conditional_edges("classify_intent", n.route_intent,
                            ["confirmation_gate", "backend_info", "select_workflow", "load_template", "respond"])
    g.add_conditional_edges("select_workflow", n.route_after_select, ["load_template", "respond", "handle_error"])
    g.add_conditional_edges("load_template", n.route_after_template, ["extract_slots", "respond"])
    g.add_edge("extract_slots", "validate_fields")
    g.add_edge("validate_fields", "check_business_rules")
    g.add_conditional_edges("check_business_rules", n.route_after_rules, ["detect_missing", "handle_error"])
    g.add_conditional_edges("detect_missing", n.route_after_missing, ["ask_followup", "generate_preview"])
    g.add_edge("ask_followup", "respond")
    g.add_edge("generate_preview", "respond")
    g.add_conditional_edges("backend_info", n.route_after_info, ["respond", "handle_error"])
    g.add_conditional_edges("confirmation_gate", n.route_after_gate, ["submit", "respond"])
    g.add_conditional_edges("submit", n.route_after_submit, ["request_approval", "respond", "handle_error"])
    g.add_edge("request_approval", "respond")
    g.add_edge("handle_error", "respond")
    g.add_conditional_edges("respond", n.route_after_respond, ["human_confirmation", END])
    return g


NODE_LABELS = {
    "receive_input": "Receive Input", "load_employee_context": "Employee Retrieval",
    "classify_intent": "Intent Detection", "select_workflow": "Workflow Selection",
    "load_template": "Template Retrieval", "extract_slots": "Slot Extraction", "validate_fields": "Field Validation",
    "check_business_rules": "Business Rules", "detect_missing": "Missing Fields", "ask_followup": "Follow-up Question",
    "backend_info": "Backend Lookup", "generate_preview": "Form Preview", "human_confirmation": "Await Confirmation",
    "confirmation_gate": "Confirmation", "submit": "Submission", "request_approval": "Approval Request",
    "handle_error": "Error Handling", "respond": "Response", "request_manager_approval": "Approval Routing",
    "await_approver_decision": "Await Approver", "apply_decision": "Apply Decision",
    "finalize_approval": "Completed",
}
