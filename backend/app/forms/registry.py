"""Loads form templates from the templates directory and from the DB (admin-added).

Adding a form = dropping a JSON file into FORM_TEMPLATES_DIR or POSTing it to
/api/templates. No agent code changes are needed.
"""
from __future__ import annotations

import json
from pathlib import Path

from app.config import settings
from app.forms.schema import FormTemplate


class TemplateRegistry:
    def __init__(self, directory: str | None = None):
        self.directory = directory

    def _dir(self) -> Path:
        return Path(self.directory or settings.templates_dir)

    def _load_files(self) -> dict[str, FormTemplate]:
        out: dict[str, FormTemplate] = {}
        d = self._dir()
        if not d.exists():
            return out
        for p in sorted(d.glob("*.json")):
            data = json.loads(p.read_text(encoding="utf-8"))
            tpl = FormTemplate.model_validate({**data, "source": "file"})
            out[tpl.id] = tpl
        return out

    def _load_db(self) -> dict[str, FormTemplate]:
        from app.db.database import session_scope
        from app.db.models import CustomFormTemplate

        out: dict[str, FormTemplate] = {}
        try:
            with session_scope() as s:
                for row in s.query(CustomFormTemplate).all():
                    out[row.id] = FormTemplate.model_validate({**row.definition, "source": "database"})
        except Exception:
            pass
        return out

    def all(self) -> dict[str, FormTemplate]:
        templates = self._load_files()
        templates.update(self._load_db())
        return templates

    def get(self, form_id: str) -> FormTemplate | None:
        return self.all().get(form_id)

    def add(self, definition: dict) -> FormTemplate:
        from app.db.database import session_scope
        from app.db.models import CustomFormTemplate

        tpl = FormTemplate.model_validate(definition)
        with session_scope() as s:
            row = s.get(CustomFormTemplate, tpl.id)
            if row:
                row.definition = definition
            else:
                s.add(CustomFormTemplate(id=tpl.id, definition=definition))
        return tpl


registry = TemplateRegistry()
