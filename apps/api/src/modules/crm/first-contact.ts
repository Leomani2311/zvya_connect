import type { Prisma } from "@zyva/database";

/**
 * First contact: the first time the business acts on an open lead (a stage move, a personal message
 * sent, an appointment booked). Set once and never moved, so "time to first contact" stays true.
 * Scoped by organisation explicitly, as well as by row-level security.
 */
export function markFirstContact(db: Pick<Prisma.TransactionClient, "lead">, organisationId: string, target: { leadId: string } | { customerId: string }, at = new Date()) {
  return db.lead.updateMany({
    where: { organisationId, firstContactAt: null, deletedAt: null, status: "OPEN", ...("leadId" in target ? { id: target.leadId } : { customerId: target.customerId }), createdAt: { lte: at } },
    data: { firstContactAt: at },
  });
}
