import { getDb, json } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { notFound, validationError } from "../lib/errors.js";
import { TemplateSchema, type FormTemplate } from "../forms/types.js";

export interface TemplateRecord {
  template: FormTemplate;
  enabled: boolean;
  updatedAt: string;
}

export const templateService = {
  list(opts: { includeDisabled?: boolean } = {}): TemplateRecord[] {
    const rows = getDb().prepare("SELECT * FROM form_templates ORDER BY category, name").all() as any[];
    return rows
      .filter((r) => opts.includeDisabled || r.enabled)
      .map((r) => ({ template: TemplateSchema.parse(json.parse(r.definition, {})), enabled: !!r.enabled, updatedAt: r.updated_at }));
  },
  find(id: string): FormTemplate | undefined {
    const r = getDb().prepare("SELECT * FROM form_templates WHERE id=?").get(id) as any;
    return r ? TemplateSchema.parse(json.parse(r.definition, {})) : undefined;
  },
  get(id: string): FormTemplate {
    const t = this.find(id);
    if (!t) throw notFound(`Form template '${id}' not found`);
    return t;
  },
  isEnabled(id: string): boolean {
    const r = getDb().prepare("SELECT enabled FROM form_templates WHERE id=?").get(id) as any;
    return !!r?.enabled;
  },
  /** Create or replace a template from configuration. Validated with Zod. */
  upsert(definition: unknown): FormTemplate {
    const parsed = TemplateSchema.safeParse(definition);
    if (!parsed.success) {
      throw validationError("Template is invalid: " + parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    }
    const t = parsed.data;
    const keys = new Set<string>();
    for (const f of t.fields) {
      if (keys.has(f.key)) throw validationError(`Duplicate field key '${f.key}'`);
      keys.add(f.key);
      if ((f.type === "dropdown" || f.type === "multiselect") && !f.options?.length) throw validationError(`Field '${f.key}' needs options`);
    }
    getDb()
      .prepare(`INSERT INTO form_templates (id,name,category,version,enabled,definition,updated_at) VALUES (?,?,?,?,1,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, category=excluded.category, version=excluded.version, definition=excluded.definition, updated_at=excluded.updated_at`)
      .run(t.id, t.name, t.category, t.version, JSON.stringify(t), clock.nowIso());
    return t;
  },
  setEnabled(id: string, enabled: boolean) {
    this.get(id);
    getDb().prepare("UPDATE form_templates SET enabled=?, updated_at=? WHERE id=?").run(enabled ? 1 : 0, clock.nowIso(), id);
  },
};
