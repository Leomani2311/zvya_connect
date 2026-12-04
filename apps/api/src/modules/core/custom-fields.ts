import { BadRequestException } from "@nestjs/common";
import type { CustomFieldEntity, Prisma } from "@zyva/database";

type Db = Pick<Prisma.TransactionClient, "customFieldDefinition">;
type Values = Record<string, string | number | boolean>;

/**
 * Validates custom field values against the organisation's active definitions and
 * returns the merged, cleaned object to store. Definitions are loaded once and
 * indexed by key (Map), so each value check is O(1).
 * - Unknown keys are rejected; `null` removes a value.
 * - Required fields are enforced on create, and on update when custom fields are sent.
 */
export async function resolveCustomFields(db: Db, organisationId: string, entity: CustomFieldEntity, input: Record<string, unknown> | undefined, existing: unknown, mode: "create" | "update"): Promise<Values | undefined> {
  if (input === undefined && mode === "update") return undefined;
  const defs = await db.customFieldDefinition.findMany({ where: { organisationId, entity, archivedAt: null } });
  if (!defs.length && (!input || !Object.keys(input).length)) return undefined;
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const result: Values = { ...((existing && typeof existing === "object" ? existing : {}) as Values) };
  const errors: string[] = [];
  for (const [key, raw] of Object.entries(input ?? {})) {
    const def = byKey.get(key);
    if (!def) { errors.push(`Unknown field "${key}"`); continue; }
    if (raw === null || raw === "") { delete result[key]; continue; }
    switch (def.type) {
      case "TEXT":
        if (typeof raw !== "string" || raw.length > 500) errors.push(`${def.label}: text up to 500 characters`); else result[key] = raw.trim();
        break;
      case "NUMBER": {
        const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
        if (!Number.isFinite(n)) errors.push(`${def.label}: must be a number`); else result[key] = n;
        break;
      }
      case "DATE":
        if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw))) errors.push(`${def.label}: use a date like 2026-12-31`); else result[key] = raw;
        break;
      case "SELECT":
        if (typeof raw !== "string" || !def.options.includes(raw)) errors.push(`${def.label}: choose one of ${def.options.join(", ")}`); else result[key] = raw;
        break;
      case "BOOLEAN":
        if (typeof raw !== "boolean") errors.push(`${def.label}: must be yes or no`); else result[key] = raw;
        break;
    }
  }
  // Values for archived definitions are kept but hidden; only active required fields are enforced.
  for (const def of defs) if (def.required && (result[def.key] === undefined)) errors.push(`${def.label} is required`);
  if (errors.length) throw new BadRequestException({ code: "CUSTOM_FIELD_ERROR", message: errors.join("; "), issues: errors });
  return result;
}
