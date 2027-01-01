import { HttpException, HttpStatus } from "@nestjs/common";
import type { Prisma } from "@zyva/database";
import { LIMIT_ENTRIES, type LimitKey } from "./entitlement-registry.js";
import { subscriptionTerms, type SubscriptionTerms } from "./subscription-terms.js";

type Db = Pick<Prisma.TransactionClient, "organisation" | "plan" | "membership" | "customer" | "organisationLimitOverride">;
/** The registry's limits that are enforced today (the rest are listed but not yet checked). */
export type LimitKind = Extract<LimitKey, "users" | "customers">;

/** Members counted against a plan's user limit: active members and pending invitations. */
export const countUsers = (db: Pick<Prisma.TransactionClient, "membership">, organisationId: string) =>
  db.membership.count({ where: { organisationId, status: { in: ["ACTIVE", "INVITED"] } } });
/** Customers counted against a plan's customer limit: not deleted and not merged into another. */
export const countCustomers = (db: Pick<Prisma.TransactionClient, "customer">, organisationId: string) =>
  db.customer.count({ where: { organisationId, deletedAt: null, mergedIntoId: null } });

/** Where each enforced limit lives on a plan. The only place that maps registry keys to plan columns. */
const PLAN_COLUMNS = { users: "maxUsers", customers: "maxCustomers" } as const satisfies Record<LimitKind, string>;
type PlanLimits = { name: string; maxUsers: number | null; maxCustomers: number | null };

/**
 * A limit's value and why. `max` null: nothing limits it.
 * - subscription: the subscription's plan sets it (null: unlimited), plus add-ons (`addons`).
 * - lapsed: the subscription ended: its last plan's value, without add-ons.
 * - plan: legacy, for organisations that never subscribed: the organisation's plan sets it (a null
 *   column on the plan means unlimited).
 * - no_plan: legacy behaviour for organisations without a plan or subscription: unlimited (extras
 *   change nothing).
 * - not_enforced: listed in the registry, not checked by the server yet.
 * In every enforced case, any extra granted by a platform admin (`extra`, from active
 * OrganisationLimitOverride rows) is added. `planMax`, `addons` and `extra` are given so the admin
 * console can show the sum.
 */
export type ResolvedLimit =
  | { max: number | null; enforced: true; source: "subscription" | "lapsed" | "plan" | "no_plan"; planMax: number | null; addons: number; extra: number }
  | { max: null; enforced: false; source: "not_enforced" };

/** The legacy rule, for organisations that never subscribed. */
export function limitFromPlan(plan: PlanLimits | null, key: LimitKey, extra = 0): ResolvedLimit {
  if (!LIMIT_ENTRIES[key].enforced || !(key in PLAN_COLUMNS)) return { max: null, enforced: false, source: "not_enforced" };
  if (!plan) return { max: null, enforced: true, source: "no_plan", planMax: null, addons: 0, extra };
  const planMax = plan[PLAN_COLUMNS[key as LimitKind]] ?? null;
  return { max: planMax === null ? null : planMax + extra, enforced: true, source: "plan", planMax, addons: 0, extra };
}

/** The one rule for limits: the subscription's terms when there is one, else the legacy plan. */
export function resolveLimit(terms: SubscriptionTerms, legacyPlan: PlanLimits | null, key: LimitKey, extra = 0): ResolvedLimit {
  if (terms.state === "none") return limitFromPlan(legacyPlan, key, extra);
  if (!LIMIT_ENTRIES[key].enforced) return { max: null, enforced: false, source: "not_enforced" };
  const planMax = terms.planLimits[key];
  const addons = terms.state === "in_force" ? terms.addons[key] : 0;
  return { max: planMax === null ? null : planMax + addons + extra, enforced: true, source: terms.state === "in_force" ? "subscription" : "lapsed", planMax, addons, extra };
}

/** Overrides in force now: not revoked and not expired. */
export const activeOverride = (now = new Date()) => ({ revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }) satisfies Prisma.OrganisationLimitOverrideWhereInput;

/** The extra capacity in force for one limit (the sum of active overrides). */
export async function activeExtra(db: Pick<Prisma.TransactionClient, "organisationLimitOverride">, organisationId: string, key: LimitKey) {
  const sum = await db.organisationLimitOverride.aggregate({ where: { organisationId, limitKey: key, ...activeOverride() }, _sum: { extra: true } });
  return sum._sum.extra ?? 0;
}

/**
 * Refuses to add `adding` users or customers beyond the organisation's limit (resolveLimit).
 * Call inside the transaction that adds them. Two requests at the same moment can each pass the
 * check, so a limit can be exceeded by a few rows; it is a commercial limit, not a security boundary.
 * `terms` is for tests; otherwise the subscription's terms are read here.
 */
export async function assertWithinLimit(db: Db, organisationId: string, kind: LimitKind, adding = 1, terms?: SubscriptionTerms) {
  const subscription = terms ?? await subscriptionTerms(organisationId);
  const organisation = subscription.state === "none" ? await db.organisation.findUnique({ where: { id: organisationId }, select: { planId: true } }) : null;
  const plan = organisation?.planId ? await db.plan.findUnique({ where: { id: organisation.planId }, select: { name: true, maxUsers: true, maxCustomers: true } }) : null;
  const extra = subscription.state !== "none" || plan ? await activeExtra(db, organisationId, kind) : 0;
  const resolved = resolveLimit(subscription, plan, kind, extra);
  if (resolved.max === null || !resolved.enforced) return;
  const limit = resolved.max;
  const used = kind === "users" ? await countUsers(db, organisationId) : await countCustomers(db, organisationId);
  if (used + adding > limit) {
    const what = kind === "users" ? "team members" : "customers";
    const parts = [resolved.addons ? `${resolved.addons} from add-ons` : "", extra ? `${extra} extra from Zyva` : ""].filter(Boolean);
    const allowance = parts.length ? `${limit} ${what} (including ${parts.join(" and ")})` : `${limit} ${what}`;
    const name = subscription.state === "none" ? plan!.name : subscription.plan?.name ?? "current";
    const message = subscription.state === "lapsed"
      ? `Your ${name} subscription has ended, so add-ons no longer apply: you can have ${allowance} and you have ${used}. Remove some or renew your subscription.`
      : `Your ${name} plan allows ${allowance} and you have ${used}. Remove some or ask Zyva support to upgrade your plan.`;
    throw new HttpException(message, HttpStatus.PAYMENT_REQUIRED);
  }
}
