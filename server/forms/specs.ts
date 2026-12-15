import { templateService } from "../services/templates.js";

/** Compact field descriptions given to the model so it knows exact keys, types and options. */
export function fieldSpecs(formId: string) {
  return templateService.get(formId).fields.map((f) => ({
    key: f.key,
    label: f.label,
    type: f.type,
    ...(f.options ? { options: f.options.map((o) => ({ value: o.value, label: o.label, ...(o.aliases?.length ? { aliases: o.aliases } : {}) })) } : {}),
    ...(f.readOnly || f.computed ? { read_only: true } : {}),
    ...(f.validation?.afterField ? { after: f.validation.afterField } : {}),
  }));
}
export type FieldSpec = ReturnType<typeof fieldSpecs>[number];
