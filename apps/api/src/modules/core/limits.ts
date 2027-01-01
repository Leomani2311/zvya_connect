import { HttpException, HttpStatus } from "@nestjs/common";
import type { Prisma } from "@zyva/database";
import type { LimitKey } from "./entitlement-registry.js";

type Db = Pick<Prisma.TransactionClient, "organisation" | "plan" | "membership" | "customer">;
/** The registry's limits that are enforced today (the rest are listed but not yet checked). */
export type LimitKind = Extract<LimitKey, "users" | "customers">;

/** Members counted against a plan's user limit: active members and pending invitations. */
export const countUsers = (db: Pick<Prisma.TransactionClient, "membership">, organisationId: string) =>
  db.membership.count({ where: { organisationId, status: { in: ["ACTIVE", "INVITED"] } } });
/** Customers counted against a plan's customer limit: not deleted and not merged into another. */
export const countCustomers = (db: Pick<Prisma.TransactionClient, "customer">, organisationId: string) =>
  db.customer.count({ where: { organisationId, deletedAt: null, mergedIntoId: null } });

/**
 * Refuses to add `adding` users or customers beyond the organisation's plan limit (Plan.maxUsers,
 * Plan.maxCustomers; no plan or a null limit means unlimited). Call inside the transaction that adds
 * them. Two requests at the same moment can each pass the check, so a limit can be exceeded by a
 * few rows; it is a commercial limit, not a security boundary.
 */
export async function assertWithinLimit(db: Db, organisationId: string, kind: LimitKind, adding = 1) {
  const organisation = await db.organisation.findUnique({ where: { id: organisationId }, select: { planId: true } });
  if (!organisation?.planId) return;
  const plan = await db.plan.findUnique({ where: { id: organisation.planId }, select: { name: true, maxUsers: true, maxCustomers: true } });
  const limit = kind === "users" ? plan?.maxUsers : plan?.maxCustomers;
  if (limit === null || limit === undefined) return;
  const used = kind === "users" ? await countUsers(db, organisationId) : await countCustomers(db, organisationId);
  if (used + adding > limit) {
    const what = kind === "users" ? "team members" : "customers";
    throw new HttpException(`Your ${plan!.name} plan allows ${limit} ${what} and you have ${used}. Remove some or ask Zyva support to upgrade your plan.`, HttpStatus.PAYMENT_REQUIRED);
  }
}
