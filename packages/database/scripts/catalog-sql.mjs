// Prints the INSERT statements for catalog/initial-catalog.json, as pasted into migration
// 20261231073024_business_templates. Kept so that SQL can be checked against its source:
//   node scripts/catalog-sql.mjs
import { readFileSync } from "node:fs";

const catalog = JSON.parse(readFileSync(new URL("../catalog/initial-catalog.json", import.meta.url), "utf8"));
const q = (v) => v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`;
const arr = (a) => `ARRAY[${a.map(q).join(", ")}]::text[]`;
const json = (v) => `${q(JSON.stringify(v))}::jsonb`;
const out = [];

out.push("-- Business sizes");
for (const [i, s] of catalog.sizes.entries()) {
  out.push(`INSERT INTO "BusinessSizeProfile" ("size", "label", "minEmployees", "maxEmployees", "description", "recommendations", "position", "updatedAt") VALUES (${q(s.size)}, ${q(s.label)}, ${s.minEmployees}, ${s.maxEmployees ?? "NULL"}, ${q(s.description)}, ${json(s.recommendations)}, ${i}, now());`);
}
out.push("", "-- Module catalogue");
for (const [i, m] of catalog.modules.entries()) {
  out.push(`INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES (${q(m.key)}, ${q(m.name)}, ${q(m.description)}, ${q(m.category)}, ${q(m.icon)}, ${m.core}, ${arr(m.dependencies)}, ${q(m.availability)}, ${arr(m.featureKeys)}, ARRAY[]::text[], ${arr(m.permissions)}, ${i}, now());`);
}
out.push("", "-- Industries and categories");
for (const [i, ind] of catalog.industries.entries()) {
  out.push(`INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), ${q(ind.key)}, ${q(ind.name)}, ${q(ind.description)}, ${q(ind.icon)}, ${i}, now());`);
  for (const [j, [key, name]] of ind.categories.entries()) {
    out.push(`INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", ${q(`${ind.key}_${key}`)}, ${q(name)}, ${j}, now() FROM "Industry" WHERE "key" = ${q(ind.key)};`);
  }
}
out.push("", "-- Templates, each with a published version 1");
for (const t of catalog.templates) {
  out.push(`INSERT INTO "BusinessTemplate" ("id", "key", "name", "description", "industryId", "isDefault", "updatedAt") VALUES (gen_random_uuid(), ${q(t.key)}, ${q(t.name)}, ${q(t.description)}, ${t.industry ? `(SELECT "id" FROM "Industry" WHERE "key" = ${q(t.industry)})` : "NULL"}, ${t.isDefault}, now());`);
  out.push(`INSERT INTO "BusinessTemplateVersion" ("id", "templateId", "version", "status", "definition", "notes", "publishedAt") SELECT gen_random_uuid(), "id", 1, 'PUBLISHED', ${json(t.definition)}, 'Initial version', now() FROM "BusinessTemplate" WHERE "key" = ${q(t.key)};`);
  for (const c of t.categories) {
    out.push(`UPDATE "BusinessCategory" SET "templateId" = (SELECT "id" FROM "BusinessTemplate" WHERE "key" = ${q(t.key)}) WHERE "key" = ${q(`${t.industry}_${c}`)};`);
  }
}
console.log(out.join("\n"));
