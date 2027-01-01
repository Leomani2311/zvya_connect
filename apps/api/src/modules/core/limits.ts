import { HttpException, HttpStatus } from "@nestjs/common";
import type { Prisma } from "@zyva/database";
import { LIMIT_ENTRIES, type LimitKey } from "./entitlement-registry.js";

type Db = Pick<Prisma.TransactionClient, "organisation" | "plan" | "membership" | "customer">;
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
 * - plan: the organisation's plan sets it (a null column on the plan means unlimited).
 * - no_plan: legacy behaviour for organisations without a plan: unlimited.
 * - not_enforced: listed in the registry, not checked by the server yet.
 */
export type ResolvedLimit = { max: number | null; enforced: boolean; source: "plan" | "no_plan" | "not_enforced" };

/** The one rule for limits. */
export function limitFromPlan(plan: PlanLimits | null, key: LimitKey): ResolvedLimit {
  if (!LIMIT_ENTRIES[key].enforced || !(key in PLAN_COLUMNS)) return { max: null, enforced: false, source: "not_enforced" };
  if (!plan) return { max: null, enforced: true, source: "no_plan" };
  return { max: plan[PLAN_COLUMNS[key as LimitKind]] ?? null, enforced: true, source: "plan" };
}

/**
 * Refuses to add `adding` users or customers beyond the organisation's limit (limitFromPlan).
 * Call inside the transaction that adds them. Two requests at the same moment can each pass the
 * check, so a limit can be exceeded by a few rows; it is a commercial limit, not a security boundary.
 */
export async function assertWithinLimit(db: Db, organisationId: string, kind: LimitKind, adding = 1) {
  const organisation = await db.organisation.findUnique({ where: { id: organisationId }, select: { planId: true } });
  const plan = organisation?.planId ? await db.plan.findUnique({ where: { id: organisation.planId }, select: { name: true, maxUsers: true, maxCustomers: true } }) : null;
  const limit = limitFromPlan(plan, kind).max;
  if (limit === null) return;
  const used = kind === "users" ? await countUsers(db, organisationId) : await countCustomers(db, organisationId);
  if (used + adding > limit) {
    const what = kind === "users" ? "team members" : "customers";
    throw new HttpException(`Your ${plan!.name} plan allows ${limit} ${what} and you have ${used}. Remove some or ask Zyva support to upgrade your plan.`, HttpStatus.PAYMENT_REQUIRED);
  }
}
