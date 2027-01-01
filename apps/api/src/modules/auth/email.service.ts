import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

@Injectable()
export class EmailService {
  private readonly ses = new SESv2Client({ region: process.env.AWS_REGION ?? "ap-south-1" });

  isConfigured() {
    return Boolean(process.env.EMAIL_FROM);
  }

  /** Checked by the API before it queues an email, so a missing setup is reported instead of failing in the worker. */
  assertConfigured() {
    if (!this.isConfigured()) throw new ServiceUnavailableException("Email delivery is not configured. Set EMAIL_FROM and AWS credentials.");
  }

  async sendVerification(to: string, token: string) {
    const from = process.env.EMAIL_FROM;
    if (!from) throw new ServiceUnavailableException("Email delivery is not configured. Set EMAIL_FROM and AWS credentials.");
    const url = `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/verify-email?token=${encodeURIComponent(token)}`;
    await this.ses.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: "Verify your Zyva Connect email", Charset: "UTF-8" },
        Body: { Text: { Data: `Verify your Zyva Connect account by opening this link: ${url}\n\nThis link expires in 24 hours. If you did not create this account, you can ignore this email.`, Charset: "UTF-8" } },
      } },
    }));
  }

  /** Link the invited person opens to join; built by TeamService so it can also be shown in development. */
  static invitationUrl(token: string) {
    return `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/accept-invite?token=${encodeURIComponent(token)}`;
  }

  async sendInvitation(to: string, details: { organisationName: string; inviterName: string; token: string }) {
    const from = process.env.EMAIL_FROM;
    if (!from) throw new ServiceUnavailableException("Email delivery is not configured. Set EMAIL_FROM and AWS credentials.");
    const url = EmailService.invitationUrl(details.token);
    await this.ses.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: `${details.inviterName} invited you to ${details.organisationName} on Zyva Connect`, Charset: "UTF-8" },
        Body: { Text: { Data: `${details.inviterName} has invited you to join ${details.organisationName} on Zyva Connect.\n\nAccept the invitation by opening this link: ${url}\n\nThis link expires in 7 days. If you were not expecting this, you can ignore this email.`, Charset: "UTF-8" } },
      } },
    }));
  }

  /** Link that accepts an invitation to the admin team (page /platform-invite). */
  static platformInvitationUrl(token: string) {
    return `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/platform-invite?token=${encodeURIComponent(token)}`;
  }

  async sendPlatformInvitation(to: string, details: { inviterName: string; token: string }) {
    const from = process.env.EMAIL_FROM;
    if (!from) throw new ServiceUnavailableException("Email delivery is not configured. Set EMAIL_FROM and AWS credentials.");
    const url = EmailService.platformInvitationUrl(details.token);
    await this.ses.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: `${details.inviterName} invited you to the Zyva Connect admin team`, Charset: "UTF-8" },
        Body: { Text: { Data: `${details.inviterName} has invited you to the Zyva Connect admin console.\n\nAccept the invitation by opening this link: ${url}\n\nYou will set up two-step verification when you first sign in. This link works once and expires in 7 days. If you were not expecting this, tell your security contact and ignore this email.`, Charset: "UTF-8" } },
      } },
    }));
  }

  /** Renewal reminders (pay per period: nothing is charged automatically, so people need telling). */
  async sendBillingReminder(to: string[], details: { organisationName: string; stage: "week" | "day" | "grace"; periodEnd: Date; graceEnd: Date }) {
    const from = process.env.EMAIL_FROM;
    if (!from) throw new ServiceUnavailableException("Email delivery is not configured. Set EMAIL_FROM and AWS credentials.");
    const date = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
    const url = `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/settings/billing`;
    const name = details.organisationName;
    const [subject, body] = details.stage === "grace"
      ? [`${name}: your Zyva Connect plan needs renewing`, `The paid period for ${name} ended on ${date(details.periodEnd)}. Everything keeps working until ${date(details.graceEnd)}; after that only the core features stay on (all your data is kept).`]
      : details.stage === "day"
        ? [`${name}: your Zyva Connect plan ends tomorrow`, `The paid period for ${name} ends on ${date(details.periodEnd)}. Renew now to keep everything working without a break.`]
        : [`${name}: your Zyva Connect plan ends on ${date(details.periodEnd)}`, `The paid period for ${name} ends on ${date(details.periodEnd)}. You can renew now; the new period starts when the current one ends.`];
    await this.ses.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { BccAddresses: to },
      Content: { Simple: {
        Subject: { Data: subject, Charset: "UTF-8" },
        Body: { Text: { Data: `${body}\n\nRenew on Plan & billing: ${url}\n\nNothing is charged automatically. You are receiving this because you manage billing for ${name}.`, Charset: "UTF-8" } },
      } },
    }));
  }

  async sendPasswordReset(to: string, token: string) {
    const from = process.env.EMAIL_FROM;
    if (!from) throw new ServiceUnavailableException("Email delivery is not configured. Set EMAIL_FROM and AWS credentials.");
    const url = `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/reset-password?token=${encodeURIComponent(token)}`;
    await this.ses.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: "Reset your Zyva Connect password", Charset: "UTF-8" },
        Body: { Text: { Data: `Reset your Zyva Connect password by opening this link: ${url}\n\nThis link expires in one hour. If you did not request this, you can ignore this email.`, Charset: "UTF-8" } },
      } },
    }));
  }
}
