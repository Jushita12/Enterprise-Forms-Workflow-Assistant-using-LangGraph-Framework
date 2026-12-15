"""Mock authentication: the caller identifies with the X-Employee-Id header.

DEVELOPMENT/DEMO ONLY. This is not real authentication; it exists to simulate
role-based access. Every endpoint still checks permissions server side.
"""
from __future__ import annotations

from fastapi import Header, HTTPException

from app.services.errors import NotFound
from app.services.mock_backend import get_backend


def current_employee(x_employee_id: str | None = Header(default=None)) -> dict:
    if not x_employee_id:
        raise HTTPException(status_code=401, detail="Select a test employee (X-Employee-Id header missing)")
    try:
        return get_backend().employees.get_profile(x_employee_id)
    except NotFound:
        raise HTTPException(status_code=401, detail="Unknown employee")


def require_admin(emp: dict) -> dict:
    if "admin" not in emp.get("roles", []):
        raise HTTPException(status_code=403, detail="Administrator role required")
    return emp


def require_approver(emp: dict) -> dict:
    if not ({"approver", "admin"} & set(emp.get("roles", []))):
        raise HTTPException(status_code=403, detail="Approver role required")
    return emp
