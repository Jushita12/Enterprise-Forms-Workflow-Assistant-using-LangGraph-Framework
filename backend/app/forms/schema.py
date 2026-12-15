"""Typed form-template definitions. Templates live in JSON files (or the DB) and are
validated against these models when loaded."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

FieldType = Literal[
    "text", "long_text", "number", "date", "date_range", "dropdown",
    "multi_select", "checkbox", "radio", "email", "file",
]


class Condition(BaseModel):
    """A condition on a collected field or a computed value.

    Exactly one of `field` / `computed` must be given, plus one operator.
    """

    field: str | None = None
    computed: str | None = None
    equals: Any = None
    not_equals: Any = None
    in_: list[Any] | None = Field(default=None, alias="in")
    gt: float | None = None
    gte: float | None = None
    lt: float | None = None
    truthy: bool | None = None

    model_config = {"populate_by_name": True}


class FieldOption(BaseModel):
    value: str
    label: str


class FieldValidation(BaseModel):
    min_length: int | None = None
    max_length: int | None = None
    min: float | None = None
    max: float | None = None
    integer: bool | None = None
    pattern: str | None = None
    pattern_hint: str | None = None
    not_past: bool | None = None
    not_future: bool | None = None
    max_age_days: int | None = None
    after_field: str | None = None
    on_or_after_field: str | None = None


class FieldDef(BaseModel):
    id: str
    label: str
    type: FieldType
    required: bool = False
    required_if: Condition | None = None
    readonly: bool = False
    source: str | None = None  # e.g. profile.id
    computed: str | None = None  # key in computed values
    default: Any = None
    question: str | None = None
    help: str | None = None
    options: list[FieldOption] = Field(default_factory=list)
    option_aliases: dict[str, list[str]] = Field(default_factory=dict)
    aliases: list[str] = Field(default_factory=list)
    validation: FieldValidation = Field(default_factory=FieldValidation)

    @field_validator("options", mode="before")
    @classmethod
    def _normalise_options(cls, v):
        out = []
        for o in v or []:
            if isinstance(o, str):
                out.append({"value": o, "label": o})
            else:
                out.append(o)
        return out


class ApprovalRule(BaseModel):
    when: Condition
    reason: str


class ApprovalConfig(BaseModel):
    approver: Literal["manager", "admin"] = "manager"
    default_required: bool = False
    rules: list[ApprovalRule] = Field(default_factory=list)


class SubmissionConfig(BaseModel):
    destination: str
    tool: str = "submit_business_form"
    reference_prefix: str = "REQ"


class FormTemplate(BaseModel):
    id: str
    name: str
    description: str = ""
    category: str = "Business"
    workflow: Literal["leave", "business_form"] = "business_form"
    rules_module: str | None = None
    permission: str | None = None
    keywords: list[str] = Field(default_factory=list)
    submission: SubmissionConfig
    approval: ApprovalConfig = Field(default_factory=ApprovalConfig)
    fields: list[FieldDef]
    sensitive_systems: list[str] = Field(default_factory=list)
    source: str = "file"

    def field(self, field_id: str) -> FieldDef | None:
        return next((f for f in self.fields if f.id == field_id), None)
