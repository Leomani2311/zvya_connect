import { Logger } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant, type FeedbackTrigger, type Prisma } from "@zyva/database";
import { featuresFor } from "../core/features.js";
import type { MessagingService } from "../messaging/messaging.service.js";

// Customer feedback after a close (docs/CUSTOMER_FEEDBACK.md). A close (lead won or lost, appointment
// completed, follow-up done) schedules one request; the worker's sweep sends the business's feedback
// email when it's due, unless the close was undone, the customer was asked recently, or they can't be
// emailed. The customer rates 1-5 on a public page.

type Db = Prisma.TransactionClient;
type Source = { leadId: string } | { appointmentId: string } | { taskId: string };

const log = new Logger("Feedback");
const SWITCH: Record<FeedbackTrigger, ["leadWon" | "leadLost" | "appointmentCompleted" | "followUpDone", "leadWonDelayHours" | "leadLostDelayHours" | "appointmentDelayHours" | "followUpDelayHours"]> = {
  LEAD_WON: ["leadWon", "leadWonDelayHours"],
  LEAD_LOST: ["leadLost", "leadLostDelayHours"],
  APPOINTMENT_COMPLETED: ["appointmentCompleted", "appointmentDelayHours"],
  FOLLOW_UP_DONE: ["followUpDone", "followUpDelayHours"],
};

/** Called inside the transaction that closes something. Does nothing unless this trigger is switched on. */
export async function scheduleFeedback(tx: Db, organisationId: string, trigger: FeedbackTrigger, customerId: string, source: Source) {
  const settings = await tx.feedbackSettings.findUnique({ where: { organisationId } });
  if (!settings?.enabled || !settings.templateId) return;
  const [on, delay] = SWITCH[trigger];
  if (!settings[on]) return;
  if (!(await featuresFor(organisationId)).customerFeedback) return;
  // Once per lead and trigger, appointment or follow-up: closing it again doesn't ask again.
  await tx.feedbackRequest.createMany({ data: [{ organisationId, customerId, trigger, ...source, sendAt: new Date(Date.now() + settings[delay] * 3_600_000) }], skipDuplicates: true });
}

/** A close was undone (lead reopened, appointment or follow-up changed back): a request not yet sent is dropped. */
export async function cancelFeedback(tx: Db, organisationId: string, source: Source, reason: string) {
  await tx.feedbackRequest.updateMany({ where: { organisationId, status: "SCHEDULED", ...source }, data: { status: "SKIPPED", skipReason: reason } });
}

/** Why a due request should not be sent now, or null. Re-checks the close, since it may have been undone. */
async function reasonToSkip(db: Db, r: { organisationId: string; customerId: string; trigger: FeedbackTrigger; leadId: string | null; appointmentId: string | null; taskId: string | null; id: string }, cooldownDays: number) {
  if (r.leadId) {
    const lead = await db.lead.findFirst({ where: { organisationId: r.organisationId, id: r.leadId }, select: { status: true, deletedAt: true, lostReasonCode: true } });
    if (!lead || lead.deletedAt) return "The lead was deleted";
    if (lead.status !== (r.trigger === "LEAD_WON" ? "CONVERTED" : "LOST")) return "The lead was reopened";
    if (lead.lostReasonCode === "SPAM_OR_DUPLICATE") return "Lost as spam or a duplicate";
  }
  if (r.appointmentId) {
    const appointment = await db.appointment.findFirst({ where: { organisationId: r.organisationId, id: r.appointmentId }, select: { status: true } });
    if (appointment?.status !== "COMPLETED") return "The appointment is no longer completed";
  }
  if (r.taskId) {
    const task = await db.followUpTask.findFirst({ where: { organisationId: r.organisationId, id: r.taskId }, select: { status: true } });
    if (task?.status !== "COMPLETED") return "The follow-up is no longer done";
  }
  if (cooldownDays > 0) {
    const recent = await db.feedbackRequest.findFirst({ where: { organisationId: r.organisationId, customerId: r.customerId, id: { not: r.id }, status: { in: ["SENT", "ANSWERED"] }, sentAt: { gte: new Date(Date.now() - cooldownDays * 86_400_000) } }, select: { sentAt: true } });
    if (recent) return `Asked for feedback on ${recent.sentAt!.toISOString().slice(0, 10)}`;
  }
  return null;
}

/**
 * Worker sweep: sends the requests whose time has come, in each organisation's own database context.
 * Safe with several workers: each request is claimed by a conditional update. Returns how many it handled.
 */
export async function sendDueFeedback(messaging: MessagingService, now = new Date(), only?: string[]) {
  const due = await runAsSystem(() => prisma.feedbackRequest.findMany({
    where: { status: "SCHEDULED", sendAt: { lte: now }, ...(only ? { organisationId: { in: only } } : {}) },
    orderBy: { sendAt: "asc" }, take: 200, select: { id: true, organisationId: true },
  }));
  let handled = 0;
  for (const { id, organisationId } of due) {
    try {
      await runForTenant(organisationId, async () => {
        const request = await prisma.feedbackRequest.findFirst({ where: { organisationId, id, status: "SCHEDULED" } });
        if (!request) return;
        const settings = await prisma.feedbackSettings.findUnique({ where: { organisationId } });
        const skip = !settings?.enabled || !settings.templateId ? "Feedback requests were turned off"
          : !(await featuresFor(organisationId)).customerFeedback ? "Customer feedback is not available for this organisation"
          : await reasonToSkip(prisma, request, settings.cooldownDays);
        const outcome = skip ? { status: "SKIPPED" as const, reason: skip } : await messaging.queueFeedback(organisationId, id, settings!.templateId!);
        if (outcome.status === "SKIPPED") await prisma.feedbackRequest.updateMany({ where: { id, status: "SCHEDULED" }, data: { status: "SKIPPED", skipReason: outcome.reason.slice(0, 200) } });
      });
      handled++;
    } catch (e) {
      log.warn({ msg: "feedback request not sent", requestId: id, error: (e as Error).message });
    }
  }
  return handled;
}
