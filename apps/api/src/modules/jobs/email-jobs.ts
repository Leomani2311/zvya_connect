import { Injectable, Logger } from "@nestjs/common";
import { runAsSystem } from "@zyva/database";
import { EmailService } from "../auth/email.service.js";
import { DatabaseService } from "../core/database.service.js";
import { decryptSecret } from "../core/crypto.js";
import { hashToken } from "../core/tokens.js";
import { permissionsFor } from "../core/permissions.js";
import { GRACE_DAYS } from "../core/subscription-lifecycle.js";
import type { JobPayloads } from "./jobs.js";

/**
 * Account and invitation emails. A job is skipped when its link can no longer be used (the token
 * was replaced by a newer one, used, or expired), so a late or repeated job never sends a dead link.
 */
@Injectable()
export class EmailJobs {
  private readonly log = new Logger("EmailJobs");
  constructor(private readonly db: DatabaseService, private readonly email: EmailService) {}

  async account(payload: JobPayloads["email.account"]) {
    const token = decryptSecret("job-token", payload.tokenEnc);
    const where = { userId: payload.userId, tokenHash: hashToken(token), consumedAt: null, expiresAt: { gt: new Date() } };
    const live = payload.kind === "verify"
      ? await this.db.client.verificationToken.findFirst({ where, select: { id: true } })
      : await this.db.client.passwordResetToken.findFirst({ where, select: { id: true } });
    if (!live) { this.log.log({ msg: "skipped an account email whose link is no longer valid", kind: payload.kind }); return; }
    const user = await this.db.client.user.findUnique({ where: { id: payload.userId }, select: { email: true, disabledAt: true } });
    if (!user || user.disabledAt) return;
    if (payload.kind === "verify") await this.email.sendVerification(user.email, token);
    else await this.email.sendPasswordReset(user.email, token);
  }

  /** Runs in the invitation's organisation (runForTenant). */
  async invitation(organisationId: string, payload: JobPayloads["email.invitation"]) {
    const token = decryptSecret("job-token", payload.tokenEnc);
    const invitation = await this.db.client.membership.findFirst({
      where: { organisationId, id: payload.membershipId, status: "INVITED", inviteTokenHash: hashToken(token), inviteExpiresAt: { gt: new Date() } },
      select: { invitedById: true, user: { select: { email: true } }, organisation: { select: { name: true } } },
    });
    if (!invitation) { this.log.log({ msg: "skipped an invitation email whose link is no longer valid" }); return; }
    const inviter = invitation.invitedById ? await this.db.client.user.findUnique({ where: { id: invitation.invitedById }, select: { fullName: true } }) : null;
    await this.email.sendInvitation(invitation.user.email, { organisationName: invitation.organisation.name, inviterName: inviter?.fullName ?? "A colleague", token });
  }

  /** Admin team invitations are platform-only rows: read in the system context. */
  async platformInvitation(payload: JobPayloads["email.platform_invitation"]) {
    const token = decryptSecret("job-token", payload.tokenEnc);
    const invitation = await runAsSystem(() => this.db.client.platformAdminInvitation.findFirst({
      where: { id: payload.invitationId, tokenHash: hashToken(token), acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { email: true, invitedById: true },
    }));
    if (!invitation) { this.log.log({ msg: "skipped an admin invitation email whose link is no longer valid" }); return; }
    const inviter = await runAsSystem(() => this.db.client.user.findUnique({ where: { id: invitation.invitedById }, select: { fullName: true } }));
    await this.email.sendPlatformInvitation(invitation.email, { inviterName: inviter?.fullName ?? "A Zyva Connect admin", token });
  }

  /**
   * A renewal reminder to everyone who manages billing in the organisation. Skipped when it no longer
   * applies: renewed (the period end moved), cancelled, ended, or the stage has passed.
   */
  async billingReminder(payload: JobPayloads["email.billing_reminder"]) {
    const s = await runAsSystem(() => this.db.client.subscription.findUnique({
      where: { id: payload.subscriptionId },
      select: { organisationId: true, status: true, cancelAtPeriodEnd: true, currentPeriodEnd: true, organisation: { select: { name: true, status: true } } },
    }));
    const wanted = payload.stage === "grace" ? "PAST_DUE" : "ACTIVE";
    if (!s || s.status !== wanted || s.cancelAtPeriodEnd || s.currentPeriodEnd?.toISOString() !== payload.periodEnd || s.organisation.status !== "ACTIVE") {
      this.log.log({ msg: "skipped a billing reminder that no longer applies", stage: payload.stage });
      return;
    }
    const members = await runAsSystem(() => this.db.client.membership.findMany({
      where: { organisationId: s.organisationId, status: "ACTIVE", user: { disabledAt: null } },
      select: { role: true, customRole: { select: { permissions: true } }, user: { select: { email: true } } },
    }));
    const to = [...new Set(members.filter((m) => permissionsFor(m.role, m.customRole?.permissions).includes("billing.manage")).map((m) => m.user.email))].slice(0, 20);
    if (!to.length) return;
    const end = s.currentPeriodEnd!;
    await this.email.sendBillingReminder(to, { organisationName: s.organisation.name, stage: payload.stage, periodEnd: end, graceEnd: new Date(end.getTime() + GRACE_DAYS * 86_400_000) });
  }
}
