import { Logger } from "@nestjs/common";
import { prisma, runAsSystem, type Prisma } from "@zyva/database";

type Tx = Prisma.TransactionClient;

/** Trials last 30 days, with no card (decided 2027-01-01). */
export const TRIAL_DAYS = 30;
/** PlatformSetting holding the plan new organisations trial: { planItemId } or null (no trials). */
export const TRIAL_PLAN_KEY = "billing.trialPlan";

/** A plan that can be given to an organisation: active, real (not a placeholder), with a published version. */
export const sellablePlanWhere = (id?: string) => ({
  ...(id ? { id } : {}), kind: "PLAN", status: "ACTIVE", placeholder: false, versions: { some: { status: "PUBLISHED" } },
}) satisfies Prisma.CatalogueItemWhereInput;

/** The plan chosen for sign-up trials, if it is still sellable; null otherwise. */
export async function trialPlan(db: Pick<Tx, "platformSetting" | "catalogueItem">) {
  const setting = await db.platformSetting.findUnique({ where: { key: TRIAL_PLAN_KEY } });
  const id = (setting?.value as { planItemId?: unknown } | null)?.planItemId;
  if (typeof id !== "string") return null;
  return db.catalogueItem.findFirst({
    where: sellablePlanWhere(id),
    select: { id: true, code: true, name: true, versions: { where: { status: "PUBLISHED" }, select: { id: true } } },
  });
}

/**
 * Starts the 30-day trial for an organisation that has just signed up, inside the transaction that
 * creates it (system context). No trial when no trial plan is chosen, or the chosen plan is no longer
 * sellable: the organisation then keeps the legacy rules, as before. Returns the subscription id.
 */
export async function startSignupTrial(tx: Tx, organisationId: string, userId: string, now = new Date()) {
  const plan = await trialPlan(tx);
  if (!plan?.versions[0]) return null;
  const end = new Date(now.getTime() + TRIAL_DAYS * 86_400_000);
  const subscription = await tx.subscription.create({ data: {
    organisationId, status: "TRIALING", source: "TRIAL", currentPeriodStart: now, currentPeriodEnd: end, trialEndsAt: end, createdByUserId: userId,
  } });
  await tx.subscriptionItem.create({ data: { subscriptionId: subscription.id, organisationId, itemId: plan.id, versionId: plan.versions[0].id, kind: "PLAN", code: plan.code, name: plan.name, unitAmountPaise: 0 } });
  await tx.subscriptionChange.create({ data: {
    subscriptionId: subscription.id, organisationId, action: "created", toStatus: "TRIALING", reason: `${TRIAL_DAYS}-day free trial on sign-up`,
    actorUserId: null, metadata: { plan: plan.code, endsAt: end.toISOString(), signup: true },
  } });
  return subscription.id;
}

type Due = { id: string; organisationId: string; status: "TRIALING" | "ACTIVE" | "PAST_DUE"; source: "TRIAL" | "COMPLIMENTARY" | "MANUAL"; cancelAtPeriodEnd: boolean };

/**
 * What happens to a live subscription when its period ends; null: nothing yet.
 * - set to end with its period: cancelled;
 * - a trial or a complimentary subscription: expired;
 * - a paid one that is active: past due (the payment phase decides the grace period and renewal);
 *   one already past due waits for that phase.
 */
export function periodEndTransition(s: Pick<Due, "status" | "source" | "cancelAtPeriodEnd">): { to: "CANCELLED" | "EXPIRED" | "PAST_DUE"; reason: string } | null {
  if (s.cancelAtPeriodEnd) return { to: "CANCELLED", reason: "Ended with its period, as scheduled" };
  if (s.status === "TRIALING") return { to: "EXPIRED", reason: "The free trial ended" };
  if (s.source === "COMPLIMENTARY") return { to: "EXPIRED", reason: "The complimentary period ended" };
  if (s.status === "ACTIVE") return { to: "PAST_DUE", reason: "The period ended without a payment for the next one" };
  return null;
}

/**
 * Moves subscriptions whose period has ended to their next status, each in its own transaction with
 * a guarded update, so it is safe to run from several workers at once and to run again. Features
 * and limits do not wait for it: subscriptionTerms already treats a period that has run out as lapsed.
 */
/** `only`: limit to these organisations (tests). */
export async function expireDueSubscriptions(now = new Date(), batch = 200, only?: string[]) {
  const due = await runAsSystem(() => prisma.subscription.findMany({
    where: { status: { in: ["TRIALING", "ACTIVE", "PAST_DUE"] }, currentPeriodEnd: { lte: now }, ...(only ? { organisationId: { in: only } } : {}) },
    select: { id: true, organisationId: true, status: true, source: true, cancelAtPeriodEnd: true },
    orderBy: { currentPeriodEnd: "asc" }, take: batch,
  })) as Due[];
  const moved: Array<{ id: string; to: string }> = [];
  for (const s of due) {
    const next = periodEndTransition(s);
    if (!next) continue;
    const done = await runAsSystem(() => prisma.$transaction(async (tx) => {
      const ended = next.to !== "PAST_DUE";
      const updated = await tx.subscription.updateMany({
        where: { id: s.id, status: s.status, currentPeriodEnd: { lte: now } },
        data: { status: next.to, ...(ended ? { endedAt: now } : {}) },
      });
      if (!updated.count) return false;
      await tx.subscriptionChange.create({ data: { subscriptionId: s.id, organisationId: s.organisationId, action: next.to.toLowerCase(), fromStatus: s.status, toStatus: next.to, reason: next.reason, actorUserId: null } });
      return true;
    }));
    if (done) moved.push({ id: s.id, to: next.to });
  }
  return moved;
}

/** Runs expireDueSubscriptions every few minutes in the worker process. */
export class SubscriptionSweeper {
  private readonly log = new Logger("SubscriptionSweeper");
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  constructor(private readonly everyMs = 5 * 60_000) {}

  start() {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.everyMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  private tick() {
    if (this.running) return;
    this.running = expireDueSubscriptions()
      .then((moved) => { if (moved.length) this.log.log({ msg: "subscriptions moved at period end", count: moved.length }); })
      .catch((error: Error) => this.log.error({ msg: "subscription sweep failed", error: error.message }))
      .finally(() => { this.running = null; });
  }
}
