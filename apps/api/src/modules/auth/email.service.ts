import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

@Injectable()
export class EmailService {
  private readonly ses = new SESv2Client({ region: process.env.AWS_REGION ?? "ap-south-1" });

  isConfigured() {
    return Boolean(process.env.EMAIL_FROM);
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
