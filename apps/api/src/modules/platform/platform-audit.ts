import { Logger } from "@nestjs/common";
import { prisma, runAsSystem, type Prisma } from "@zyva/database";

export type PlatformActor = { userId: string | null; ip?: string | null; userAgent?: string | null };
export type PlatformAuditEntry = {
  action: string;
  targetType: string;
  targetId?: string | null;
  tenantId?: string | null;
  /** Field names, counts and reasons; no customer content. */
  metadata?: Prisma.InputJsonValue;
};

type Db = Pick<Prisma.TransactionClient, "platformAuditLog">;

/**
 * Appends to the platform audit log (append-only table). Pass the transaction client so the entry
 * commits or rolls back with the change; without one it is written on its own in the system context.
 */
export function recordPlatformAudit(actor: PlatformActor, entry: PlatformAuditEntry, tx?: Db) {
  const data = {
    actorUserId: actor.userId, action: entry.action, targetType: entry.targetType,
    targetId: entry.targetId ?? null, tenantId: entry.tenantId ?? null,
    ipAddress: actor.ip?.slice(0, 64) ?? null, userAgent: actor.userAgent?.slice(0, 300) ?? null,
    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  };
  // createMany: inserted without RETURNING, so it never needs to read the row back.
  if (tx) return tx.platformAuditLog.createMany({ data: [data] });
  return runAsSystem(() => prisma.platformAuditLog.createMany({ data: [data] }));
}

export type LoginRecord = { userId?: string | null; email: string; success: boolean; reason?: string | null; platform?: boolean; ip?: string | null; userAgent?: string | null };

const logger = new Logger("LoginHistory");

/** Adds a row to the sign-in history. Never fails the sign-in itself: a write error is only logged. */
export async function recordLoginEvent(event: LoginRecord) {
  try {
    await runAsSystem(() => prisma.loginEvent.createMany({ data: [{
      userId: event.userId ?? null, email: event.email.slice(0, 320), success: event.success,
      reason: event.reason?.slice(0, 60) ?? null, platform: event.platform ?? false,
      ipAddress: event.ip?.slice(0, 64) ?? null, userAgent: event.userAgent?.slice(0, 300) ?? null,
    }] }));
  } catch (error) {
    logger.error(`Could not record a sign-in event: ${(error as Error).message}`);
  }
}
