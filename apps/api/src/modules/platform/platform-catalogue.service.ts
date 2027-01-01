import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@zyva/database";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";
import { FEATURE_ENTRIES, isLimitKey, LIMIT_ENTRIES } from "../core/entitlement-registry.js";
import { parse } from "../core/validation.js";
import { recordPlatformAudit } from "./platform-audit.js";
import type { Admin } from "./platform.service.js";

type Kind = "PLAN" | "MODULE" | "BUNDLE" | "ADDON";
type Tx = Prisma.TransactionClient;
type CatalogueModule = { key: string; core: boolean; dependencies: string[]; featureKeys: string[]; availability: string };

const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };
const MAX_PAISE = 1_000_000_000;

/** What a version includes. Keys are checked against the registry and the module catalogue. */
export const Contents = z.object({
  moduleKeys: z.array(z.string().trim().max(40)).max(60).default([]),
  featureKeys: z.array(z.string().trim().max(40)).max(30).default([]),
  /** Limit key → amount. Plans: the maximum (null: unlimited). Add-ons: the amount added. */
  limits: z.record(z.string(), z.number().int().min(0).max(100_000_000).nullable()).default({}),
});
export type VersionContents = z.infer<typeof Contents>;

const ItemInput = z.object({
  kind: z.enum(["PLAN", "MODULE", "BUNDLE", "ADDON"]),
  code: z.string().trim().regex(/^[a-z][a-z0-9-]{1,39}$/, "Lower-case letters, digits and hyphens, starting with a letter (2–40)"),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(400).default(""),
  placeholder: z.boolean().default(false),
});
const ItemUpdate = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  description: z.string().trim().max(400).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
  /** Only ever cleared: turning real data back into sample data is not allowed. */
  placeholder: z.literal(false).optional(),
}).strict(); // kind and code never change: a field not listed here is refused, not ignored
const PriceInput = z.object({
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  amountPaise: z.number().int().min(0).max(MAX_PAISE),
  taxInclusive: z.boolean().default(false),
  /** Left out: now. Otherwise now or later (at most 2 years ahead). */
  effectiveFrom: z.coerce.date().optional()
    .refine((d) => !d || d.getTime() > Date.now() - 60_000, "A price cannot start in the past")
    .refine((d) => !d || d.getTime() < Date.now() + 2 * 365 * 86_400_000, "A price can start at most 2 years ahead"),
});
const DiscountInput = z.object({
  code: z.string().trim().transform((c) => c.toUpperCase()).pipe(z.string().regex(/^[A-Z0-9][A-Z0-9_-]{2,39}$/, "3–40 letters, digits, hyphens or underscores")),
  name: z.string().trim().min(2).max(80),
  kind: z.enum(["PERCENT", "FIXED"]),
  /** PERCENT: basis points (2000 = 20%). FIXED: paise. */
  value: z.number().int().min(1).max(MAX_PAISE),
  appliesTo: z.array(z.string().trim().max(40)).max(50).default([]),
  validFrom: z.coerce.date().optional(),
  validTo: z.coerce.date().nullable().optional(),
  maxRedemptions: z.number().int().min(1).max(10_000_000).nullable().optional(),
  placeholder: z.boolean().default(false),
}).refine((d) => d.kind !== "PERCENT" || d.value <= 10_000, { message: "A percentage is at most 100% (10000 basis points)", path: ["value"] })
  .refine((d) => !d.validTo || d.validTo > (d.validFrom ?? new Date()), { message: "The end must be after the start", path: ["validTo"] });
const DiscountUpdate = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
  validTo: z.coerce.date().nullable().optional(),
  maxRedemptions: z.number().int().min(1).max(10_000_000).nullable().optional(),
  placeholder: z.literal(false).optional(),
}).strict(); // the code, kind, value and what it applies to never change

/**
 * What is wrong with a version's contents for its kind. Pure, so drafts can be saved with
 * problems (and shown), while publishing requires none.
 * - Every key exists: modules in the catalogue (not retired), features and limits in the registry.
 * - A feature that a module governs comes with that module, so it is not listed on its own.
 * - Plans include every core module and the dependencies of their modules, and state every
 *   limit in the registry (a missing limit is a problem, never "unlimited").
 * - Modules and bundles sell non-core modules only (core comes with every plan), without limits.
 * - An add-on adds one limit by at least 1, and nothing else.
 */
export function contentProblems(kind: Kind, contents: VersionContents, modules: readonly CatalogueModule[]): string[] {
  const problems: string[] = [];
  const byKey = new Map(modules.map((m) => [m.key, m]));
  const governed = new Set(modules.flatMap((m) => m.featureKeys));
  const included = new Set(contents.moduleKeys);
  if (included.size !== contents.moduleKeys.length) problems.push("A module is listed twice");
  for (const key of included) {
    const m = byKey.get(key);
    if (!m) problems.push(`Unknown module "${key}"`);
    else if (m.availability === "RETIRED") problems.push(`Module "${key}" is retired`);
  }
  for (const key of contents.featureKeys) {
    if (!Object.hasOwn(FEATURE_ENTRIES, key)) problems.push(`Unknown feature "${key}"`);
    else if (governed.has(key)) problems.push(`Feature "${key}" comes with its module: include the module instead`);
  }
  for (const key of Object.keys(contents.limits)) if (!isLimitKey(key)) problems.push(`Unknown limit "${key}"`);

  const limitCount = Object.keys(contents.limits).length;
  if (kind === "PLAN") {
    for (const m of modules) if (m.core && m.availability !== "RETIRED" && !included.has(m.key)) problems.push(`A plan includes every core module: add "${m.key}"`);
    for (const key of included) for (const dep of byKey.get(key)?.dependencies ?? []) {
      if (!included.has(dep)) problems.push(`Module "${key}" needs "${dep}"`);
    }
    // Missing never means unlimited: a plan states every limit (a number, or null for unlimited).
    for (const [key, entry] of Object.entries(LIMIT_ENTRIES)) if (!Object.hasOwn(contents.limits, key)) problems.push(`Set ${/^[A-Z]{2}/.test(entry.label) ? entry.label : entry.label.charAt(0).toLowerCase() + entry.label.slice(1)} (a number, or unlimited)`);
  } else if (kind === "MODULE" || kind === "BUNDLE") {
    const min = kind === "MODULE" ? 1 : 2;
    if (included.size < min) problems.push(kind === "MODULE" ? "A module item sells at least one module" : "A bundle has at least two modules");
    for (const key of included) if (byKey.get(key)?.core) problems.push(`Module "${key}" is core: every plan already includes it`);
    if (contents.featureKeys.length || limitCount) problems.push(`A ${kind === "MODULE" ? "module item" : "bundle"} has modules only: no separate features or limits`);
  } else {
    if (included.size || contents.featureKeys.length) problems.push("An add-on adds capacity only: no modules or features");
    const values = Object.values(contents.limits);
    if (limitCount !== 1 || values[0] === null || (values[0] ?? 0) < 1) problems.push("An add-on adds exactly one limit, by at least 1");
  }
  return problems;
}

const currentPrice = (now = new Date()) => ({ effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }) satisfies Prisma.CataloguePriceWhereInput;

/** The commercial catalogue: items, versions, prices and discounts. Nothing here is sold before Sprint 5. */
@Injectable()
export class PlatformCatalogueService {
  constructor(private readonly db: DatabaseService) {}

  private modules() {
    return this.db.client.platformModule.findMany({ orderBy: { position: "asc" }, select: { key: true, name: true, category: true, core: true, dependencies: true, featureKeys: true, availability: true } });
  }

  // ---------- Items ----------

  async list(query: Record<string, string | undefined>) {
    const kind = ["PLAN", "MODULE", "BUNDLE", "ADDON"].includes(query.kind ?? "") ? query.kind as Kind : undefined;
    const items = await this.db.client.catalogueItem.findMany({
      where: kind ? { kind } : {}, orderBy: [{ kind: "asc" }, { position: "asc" }, { name: "asc" }],
      include: {
        prices: { where: currentPrice(), orderBy: { interval: "asc" } },
        versions: { where: { status: { in: ["PUBLISHED", "DRAFT"] } }, select: { version: true, status: true } },
      },
    });
    return { data: items.map(({ versions, prices, ...item }) => ({
      ...item, prices,
      publishedVersion: versions.find((v) => v.status === "PUBLISHED")?.version ?? null,
      draftVersion: versions.find((v) => v.status === "DRAFT")?.version ?? null,
    })) };
  }

  async item(id: string) {
    assertId(id);
    const [item, modules] = await Promise.all([
      this.db.client.catalogueItem.findUnique({ where: { id }, include: {
        versions: { orderBy: { version: "desc" } },
        prices: { orderBy: [{ interval: "asc" }, { effectiveFrom: "desc" }] },
      } }),
      this.modules(),
    ]);
    if (!item) throw new NotFoundException();
    const now = new Date();
    return {
      ...item,
      versions: item.versions.map((v) => {
        const contents = Contents.parse(v.contents);
        return { ...v, contents, problems: contentProblems(item.kind, contents, modules) };
      }),
      prices: item.prices.map((p) => ({ ...p, state: p.effectiveFrom > now ? "scheduled" : p.effectiveTo && p.effectiveTo <= now ? "ended" : "current" })),
      options: {
        modules: modules.filter((m) => m.availability !== "RETIRED"),
        // Features a plan can list on their own: those no module governs.
        features: Object.entries(FEATURE_ENTRIES).filter(([key]) => !modules.some((m) => m.featureKeys.includes(key))).map(([key, e]) => ({ key, label: e.label })),
        limits: Object.entries(LIMIT_ENTRIES).map(([key, e]) => ({ key, label: e.label, unit: e.unit, enforced: e.enforced })),
      },
    };
  }

  async create(actor: Admin, input: unknown) {
    const data = parse(ItemInput, input);
    const exists = await this.db.client.catalogueItem.findUnique({ where: { code: data.code }, select: { id: true } });
    if (exists) throw new BadRequestException(`The code "${data.code}" is taken. Codes are never reused.`);
    const modules = await this.modules();
    // A new plan starts with the core modules, so its first draft is nearly valid.
    const contents: VersionContents = { moduleKeys: data.kind === "PLAN" ? modules.filter((m) => m.core && m.availability !== "RETIRED").map((m) => m.key) : [], featureKeys: [], limits: {} };
    const item = await this.db.client.$transaction(async (tx) => {
      const created = await tx.catalogueItem.create({ data: { ...data, versions: { create: { version: 1, contents } } } });
      await recordPlatformAudit(actor, { action: "platform.catalogue_item_created", targetType: "CatalogueItem", targetId: created.id, metadata: { kind: data.kind, code: data.code, placeholder: data.placeholder } }, tx);
      return created;
    });
    return this.item(item.id);
  }

  /**
   * Name, description, order and status. Activating needs a published version and a current
   * price, and is refused for placeholder items: clear `placeholder` first, once real values are in.
   */
  async update(actor: Admin, id: string, input: unknown) {
    assertId(id);
    const data = parse(ItemUpdate, input);
    const item = await this.db.client.catalogueItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException();
    if (data.status && data.status !== item.status) {
      if (data.status === "DRAFT") throw new BadRequestException("An item that has been active or archived cannot go back to draft");
      if (data.status === "ACTIVE") {
        if (item.placeholder && data.placeholder !== false) throw new BadRequestException("This is placeholder data. Replace it with real values and clear \"placeholder\" before activating it.");
        const [published, price] = await Promise.all([
          this.db.client.catalogueVersion.count({ where: { itemId: id, status: "PUBLISHED" } }),
          this.db.client.cataloguePrice.count({ where: { itemId: id, ...currentPrice() } }),
        ]);
        if (!published) throw new BadRequestException("Publish a version before activating");
        if (!price) throw new BadRequestException("Add a current price before activating");
      }
    }
    const changed = Object.entries(data).filter(([key, value]) => value !== undefined && value !== (item as Record<string, unknown>)[key]).map(([key]) => key);
    if (!changed.length) return this.item(id);
    await this.db.client.$transaction(async (tx) => {
      await tx.catalogueItem.update({ where: { id }, data });
      await recordPlatformAudit(actor, { action: data.status && data.status !== item.status ? `platform.catalogue_item_${data.status.toLowerCase()}` : "platform.catalogue_item_updated", targetType: "CatalogueItem", targetId: id, metadata: { code: item.code, fields: changed, ...(data.status ? { from: item.status, to: data.status } : {}) } }, tx);
    });
    return this.item(id);
  }

  // ---------- Versions ----------

  /** A new draft, copied from the published version. One draft at a time. */
  async newVersion(actor: Admin, id: string) {
    assertId(id);
    await this.db.client.$transaction(async (tx) => {
      const versions = await tx.catalogueVersion.findMany({ where: { itemId: id }, orderBy: { version: "desc" } });
      if (!versions.length) throw new NotFoundException();
      if (versions.some((v) => v.status === "DRAFT")) throw new BadRequestException("There is already a draft: edit it");
      const base = versions.find((v) => v.status === "PUBLISHED") ?? versions[0]!;
      const created = await tx.catalogueVersion.create({ data: { itemId: id, version: versions[0]!.version + 1, contents: base.contents as Prisma.InputJsonValue } });
      await recordPlatformAudit(actor, { action: "platform.catalogue_version_created", targetType: "CatalogueVersion", targetId: created.id, metadata: { itemId: id, version: created.version, from: base.version } }, tx);
    });
    return this.item(id);
  }

  async saveDraft(actor: Admin, id: string, versionId: string, input: unknown) {
    assertId(id); assertId(versionId);
    const contents = parse(Contents, input);
    const version = await this.db.client.catalogueVersion.findFirst({ where: { id: versionId, itemId: id } });
    if (!version) throw new NotFoundException();
    if (version.status !== "DRAFT") throw new BadRequestException("A published version cannot be changed: create a new version");
    await this.db.client.$transaction(async (tx) => {
      // Guarded: a publish at the same moment wins, and this edit is refused.
      const updated = await tx.catalogueVersion.updateMany({ where: { id: versionId, status: "DRAFT" }, data: { contents } });
      if (!updated.count) throw new BadRequestException("This version was just published: create a new version");
      await recordPlatformAudit(actor, { action: "platform.catalogue_version_saved", targetType: "CatalogueVersion", targetId: versionId, metadata: { itemId: id, version: version.version } }, tx);
    });
    return this.item(id);
  }

  /** Freezes the draft (database trigger) and retires the version it replaces. */
  async publish(actor: Admin, id: string, versionId: string) {
    assertId(id); assertId(versionId);
    const [item, version, modules] = await Promise.all([
      this.db.client.catalogueItem.findUnique({ where: { id }, select: { kind: true, code: true } }),
      this.db.client.catalogueVersion.findFirst({ where: { id: versionId, itemId: id } }),
      this.modules(),
    ]);
    if (!item || !version) throw new NotFoundException();
    if (version.status !== "DRAFT") throw new BadRequestException("Only a draft can be published");
    const problems = contentProblems(item.kind, Contents.parse(version.contents), modules);
    if (problems.length) throw new BadRequestException(`Fix these first: ${problems.join("; ")}`);
    await this.db.client.$transaction(async (tx) => {
      const previous = await tx.catalogueVersion.findFirst({ where: { itemId: id, status: "PUBLISHED" }, select: { id: true, version: true } });
      if (previous) await tx.catalogueVersion.update({ where: { id: previous.id }, data: { status: "RETIRED" } });
      const published = await tx.catalogueVersion.updateMany({ where: { id: versionId, status: "DRAFT" }, data: { status: "PUBLISHED", publishedAt: new Date(), publishedById: actor.userId } });
      if (!published.count) throw new BadRequestException("This version was just published");
      await recordPlatformAudit(actor, { action: "platform.catalogue_version_published", targetType: "CatalogueVersion", targetId: versionId, metadata: { itemId: id, code: item.code, version: version.version, replaces: previous?.version ?? null } }, tx);
    });
    return this.item(id);
  }

  // ---------- Prices ----------

  /**
   * Adds a price. The open price for the same interval ends when the new one starts; a price that
   * is already scheduled later must be removed first. Prices are never edited (database trigger).
   */
  async addPrice(actor: Admin, id: string, input: unknown) {
    assertId(id);
    const data = parse(PriceInput, input);
    const from = data.effectiveFrom && data.effectiveFrom > new Date() ? data.effectiveFrom : new Date();
    await this.db.client.$transaction(async (tx) => {
      await this.lockItem(tx, id);
      const open = await tx.cataloguePrice.findFirst({ where: { itemId: id, interval: data.interval, effectiveTo: null } });
      if (open && open.effectiveFrom >= from) throw new BadRequestException("A price for this interval is already scheduled to start later. Remove it first.");
      if (open) await tx.cataloguePrice.update({ where: { id: open.id }, data: { effectiveTo: from } });
      const created = await tx.cataloguePrice.create({ data: { itemId: id, interval: data.interval, amountPaise: data.amountPaise, taxInclusive: data.taxInclusive, effectiveFrom: from, createdByUserId: actor.userId } });
      await recordPlatformAudit(actor, { action: "platform.catalogue_price_added", targetType: "CataloguePrice", targetId: created.id, metadata: {
        itemId: id, interval: data.interval, amountPaise: data.amountPaise, taxInclusive: data.taxInclusive, effectiveFrom: from.toISOString(), replaces: open ? { id: open.id, amountPaise: open.amountPaise } : null,
      } }, tx);
    });
    return this.item(id);
  }

  /** Removes a price that has not started yet; the price before it runs on again. */
  async removePrice(actor: Admin, id: string, priceId: string) {
    assertId(id); assertId(priceId);
    await this.db.client.$transaction(async (tx) => {
      await this.lockItem(tx, id);
      const price = await tx.cataloguePrice.findFirst({ where: { id: priceId, itemId: id } });
      if (!price) throw new NotFoundException();
      if (price.effectiveFrom <= new Date()) throw new BadRequestException("This price has taken effect and cannot be removed: add a new price instead");
      await tx.cataloguePrice.delete({ where: { id: priceId } });
      // Reopen the price that this one would have ended (its end is still in the future).
      const before = await tx.cataloguePrice.findFirst({ where: { itemId: id, interval: price.interval, effectiveTo: price.effectiveFrom } });
      if (before && price.effectiveTo === null) await tx.cataloguePrice.update({ where: { id: before.id }, data: { effectiveTo: null } });
      await recordPlatformAudit(actor, { action: "platform.catalogue_price_removed", targetType: "CataloguePrice", targetId: priceId, metadata: { itemId: id, interval: price.interval, amountPaise: price.amountPaise, effectiveFrom: price.effectiveFrom.toISOString() } }, tx);
    });
    return this.item(id);
  }

  /** Serialises price changes for one item (two admins adding prices at once). */
  private async lockItem(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "CatalogueItem" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw new NotFoundException();
  }

  // ---------- Discounts ----------

  async discounts() {
    return { data: await this.db.client.catalogueDiscount.findMany({ orderBy: [{ status: "asc" }, { code: "asc" }] }) };
  }

  async createDiscount(actor: Admin, input: unknown) {
    const data = parse(DiscountInput, input);
    await this.assertItemCodes(data.appliesTo);
    if (await this.db.client.catalogueDiscount.findUnique({ where: { code: data.code }, select: { id: true } })) throw new BadRequestException(`The code "${data.code}" is taken`);
    const created = await this.db.client.$transaction(async (tx) => {
      const discount = await tx.catalogueDiscount.create({ data: { ...data, validFrom: data.validFrom ?? new Date(), validTo: data.validTo ?? null, maxRedemptions: data.maxRedemptions ?? null } });
      await recordPlatformAudit(actor, { action: "platform.catalogue_discount_created", targetType: "CatalogueDiscount", targetId: discount.id, metadata: { code: data.code, kind: data.kind, value: data.value, appliesTo: data.appliesTo, placeholder: data.placeholder } }, tx);
      return discount;
    });
    return created;
  }

  /** The amount and what it applies to are fixed once created; create a new code to change them. */
  async updateDiscount(actor: Admin, id: string, input: unknown) {
    assertId(id);
    const data = parse(DiscountUpdate, input);
    const discount = await this.db.client.catalogueDiscount.findUnique({ where: { id } });
    if (!discount) throw new NotFoundException();
    if (data.status === "DRAFT" && discount.status !== "DRAFT") throw new BadRequestException("A discount that has been active or archived cannot go back to draft");
    if (data.status === "ACTIVE" && discount.placeholder && data.placeholder !== false) throw new BadRequestException("This is placeholder data. Clear \"placeholder\" before activating it.");
    if (data.validTo && data.validTo <= discount.validFrom) throw new BadRequestException("The end must be after the start");
    return this.db.client.$transaction(async (tx) => {
      const updated = await tx.catalogueDiscount.update({ where: { id }, data });
      await recordPlatformAudit(actor, { action: "platform.catalogue_discount_updated", targetType: "CatalogueDiscount", targetId: id, metadata: { code: discount.code, fields: Object.keys(data), ...(data.status ? { from: discount.status, to: data.status } : {}) } }, tx);
      return updated;
    });
  }

  private async assertItemCodes(codes: string[]) {
    if (!codes.length) return;
    const found = await this.db.client.catalogueItem.findMany({ where: { code: { in: codes } }, select: { code: true } });
    const missing = codes.filter((c) => !found.some((f) => f.code === c));
    if (missing.length) throw new BadRequestException(`Unknown catalogue item: ${missing.join(", ")}`);
  }
}
