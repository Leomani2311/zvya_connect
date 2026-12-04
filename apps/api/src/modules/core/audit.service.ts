import { Injectable } from "@nestjs/common";
import { runAsSystem, type Prisma } from "@zyva/database";
import { DatabaseService } from "./database.service.js";
import type { Ctx } from "./request-context.js";

type Db = Pick<Prisma.TransactionClient, "auditLog">;
export type AuditEntry = {
  action: string;
  objectType: string;
  objectId?: string | null;
  /** Keep metadata free of customer content: record field names and counts, not values. */
  metadata?: Prisma.InputJsonValue;
};

/** Append-only audit trail. Pass the transaction client so the entry commits or rolls back with the change. */
@Injectable()
export class AuditService {
  constructor(private readonly db: DatabaseService) {}

  record(ctx: Ctx, entry: AuditEntry, tx: Db = this.db.client) {
    return tx.auditLog.create({ data: {
      organisationId: ctx.organisationId, actorUserId: ctx.userId,
      action: entry.action, objectType: entry.objectType, objectId: entry.objectId ?? null,
      ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
    } });
  }

  /** Audit a user-level event (login, MFA change) in every organisation the user actively belongs to. */
  async recordForUser(userId: string, entry: AuditEntry) {
    // System context: one entry is written into each of the user's organisations.
    await runAsSystem(async () => {
      const memberships = await this.db.client.membership.findMany({ where: { userId, status: "ACTIVE" }, select: { organisationId: true } });
      if (!memberships.length) return;
      await this.db.client.auditLog.createMany({ data: memberships.map(({ organisationId }) => ({
        organisationId, actorUserId: userId, action: entry.action, objectType: entry.objectType, objectId: entry.objectId ?? userId,
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
      })) });
    });
  }
}

/** Names of the fields present in a partial update, for audit metadata without values. */
export const changedFields = (data: Record<string, unknown>) => Object.keys(data).filter((key) => data[key] !== undefined);
