// The entitlement registry: one list of stable keys, and the module catalogue (file and database)
// naming only keys it contains.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { prisma } from "@zyva/database";
import {
  catalogueProblems, ENTITLEMENT_KEY_PATTERN, ENTITLEMENT_KEYS, ENTITLEMENTS, FEATURE_ENTRIES, isEntitlementKey, isLimitKey, LIMIT_ENTRIES, liveCatalogueProblems,
} from "../src/modules/core/entitlement-registry.js";
import { FEATURE_KEYS, FEATURES, isFeatureKey } from "../src/modules/core/features.js";

const here = dirname(fileURLToPath(import.meta.url));
const catalogueFile = JSON.parse(readFileSync(join(here, "..", "..", "..", "..", "packages", "database", "catalog", "initial-catalog.json"), "utf8")) as {
  modules: Array<{ key: string; featureKeys?: string[]; dependencies?: string[] }>;
};

after(async () => { await prisma.$disconnect(); });

describe("the registry", () => {
  test("every key is stable-looking, typed and described", () => {
    assert.ok(ENTITLEMENT_KEYS.length >= 14);
    for (const key of ENTITLEMENT_KEYS) {
      const entry = ENTITLEMENTS[key];
      assert.match(key, ENTITLEMENT_KEY_PATTERN, `${key}: camelCase, at most 40 characters`);
      assert.ok(["feature", "capacity", "allowance"].includes(entry.type), `${key}: type`);
      assert.ok(entry.label.trim() && entry.description.trim(), `${key}: label and description`);
      if (entry.type !== "feature") assert.ok("unit" in entry && entry.unit, `${key}: a limit has a unit`);
      if (entry.type === "allowance") assert.equal("period" in entry && entry.period, "month", `${key}: an allowance has a period`);
    }
  });

  test("features and limits do not share keys, and lookups reject anything else", () => {
    const overlap = Object.keys(FEATURE_ENTRIES).filter((k) => Object.hasOwn(LIMIT_ENTRIES, k));
    assert.deepEqual(overlap, []);
    for (const bad of ["", "Reports", "reports ", "toString", "__proto__", "constructor", "unknownThing"]) {
      assert.equal(isEntitlementKey(bad), false, JSON.stringify(bad));
      assert.equal(isFeatureKey(bad), false, JSON.stringify(bad));
    }
    assert.equal(isLimitKey("users"), true);
    assert.equal(isLimitKey("reports"), false, "a feature is not a limit");
  });

  test("the feature switches are exactly the registry's features, unchanged", () => {
    assert.equal(FEATURES, FEATURE_ENTRIES);
    assert.deepEqual(FEATURE_KEYS, ["appointments", "messaging", "campaigns", "automation", "reports", "aiInsights", "companyKnowledge", "importExport", "leadCapture", "openApi", "customerFeedback", "prospecting", "aiReplies"],
      "these keys are stored in organisations' overrides and platform defaults: never rename or drop one");
  });

  test("only the limits enforced today say so", () => {
    const enforced = Object.entries(LIMIT_ENTRIES).filter(([, e]) => e.enforced).map(([k]) => k).sort();
    assert.deepEqual(enforced, ["customers", "users"]);
    assert.ok(Object.values(FEATURE_ENTRIES).every((e) => e.enforced));
  });
});

describe("the module catalogue names only registry keys", () => {
  test("in the catalogue file", () => {
    const modules = catalogueFile.modules.map((m) => ({ key: m.key, featureKeys: m.featureKeys ?? [], dependencies: m.dependencies ?? [] }));
    assert.ok(modules.length > 0);
    assert.deepEqual(catalogueProblems(modules), []);
  });

  test("in the database (the start-up check)", async () => {
    assert.deepEqual(await liveCatalogueProblems(), []);
  });

  test("an unknown key, a limit named as a feature, and a missing dependency are reported", () => {
    const problems = catalogueProblems([
      { key: "crm", featureKeys: ["reports", "reportz", "users"], dependencies: [] },
      { key: "sales", featureKeys: [], dependencies: ["crm", "billing"] },
    ]);
    assert.deepEqual(problems, [
      'module crm: governs "reportz", which is not a feature in the entitlement registry',
      'module crm: governs "users", which is not a feature in the entitlement registry',
      'module sales: depends on "billing", which is not a module',
    ]);
  });
});
