import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { Prisma, runAsSystem } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { organisationFeatures } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { parse } from "../core/validation.js";
import { CrmService } from "./crm.service.js";

// Leads straight from ad platforms. Google Ads lead forms post each lead to a webhook URL with a key
// the advertiser sets on the form (developers.google.com/google-ads/webhook). Meta lead ads come in
// through Zapier or Make (public API), and ChatGPT ads and Google Business Profile through tracked
// enquiry-form links: neither offers a lead feed to CRMs.

const hash = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");
const notConnected = () => new NotFoundException({ code: "AD_CONNECTION_NOT_FOUND", message: "Google Ads is not connected" });

/** The Google Ads lead-form webhook body. Unknown fields are ignored, as Google asks. */
const GoogleLead = z.object({
  lead_id: z.string().min(1).max(200),
  google_key: z.string().max(200).optional(),
  is_test: z.boolean().optional(),
  form_id: z.union([z.string(), z.number()]).optional(),
  campaign_id: z.union([z.string(), z.number()]).optional(),
  adgroup_id: z.union([z.string(), z.number()]).optional(),
  creative_id: z.union([z.string(), z.number()]).optional(),
  gcl_id: z.string().max(300).optional(),
  user_column_data: z.array(z.object({ column_id: z.string().max(80).optional(), column_name: z.string().max(300).optional(), string_value: z.string().max(500).optional() }).passthrough()).max(100).default([]),
}).passthrough();

/** Turns Google's columns into the fields a lead needs. */
/** Google's contact columns; every other answered column is a question the advertiser asked. */
const CONTACT_COLUMNS = new Set(["FULL_NAME", "FIRST_NAME", "LAST_NAME", "EMAIL", "WORK_EMAIL", "PHONE_NUMBER", "WORK_PHONE", "CITY", "POSTAL_CODE", "REGION", "COUNTRY", "STREET_ADDRESS"]);

/** Answers to the form's own questions, as "Question: answer" lines, for the lead's enquiry message. */
export function googleLeadAnswers(columns: Array<{ column_id?: string; column_name?: string; string_value?: string }>) {
  const lines = columns.filter((c) => c.string_value?.trim() && !(c.column_id && CONTACT_COLUMNS.has(c.column_id)))
    .map((c) => `${(c.column_name || c.column_id || "Answer").trim()}: ${c.string_value!.trim()}`);
  return lines.length ? lines.join("\n").slice(0, 2000) : undefined;
}

export function googleLeadFields(columns: Array<{ column_id?: string; string_value?: string }>) {
  const get = (...ids: string[]) => columns.find((c) => c.column_id && ids.includes(c.column_id) && c.string_value?.trim())?.string_value?.trim();
  const name = get("FULL_NAME") ?? [get("FIRST_NAME"), get("LAST_NAME")].filter(Boolean).join(" ");
  const email = get("EMAIL", "WORK_EMAIL");
  return {
    fullName: (name || "Google Ads enquiry").slice(0, 180),
    phone: get("PHONE_NUMBER", "WORK_PHONE")?.slice(0, 32),
    email: email && z.email().safeParse(email).success ? email.slice(0, 320) : undefined,
    city: get("CITY")?.slice(0, 100),
  };
}

const view = (c: { id: string; platform: string; keyHint: string; sourceName: string; active: boolean; leadCount: number; lastLeadAt: Date | null; lastTestAt: Date | null; createdAt: Date }) => ({
  id: c.id, platform: c.platform, keyHint: c.keyHint, sourceName: c.sourceName, active: c.active, leadCount: c.leadCount,
  lastLeadAt: c.lastLeadAt, lastTestAt: c.lastTestAt, createdAt: c.createdAt, webhookPath: `/public/ad-leads/google-ads/${c.id}`,
});

@Injectable()
export class AdLeadsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly crm: CrmService) {}

  async list(organisationId: string) {
    const rows = await this.db.client.adLeadConnection.findMany({ where: { organisationId } });
    return rows.map(view);
  }

  /** Connects Google Ads, or replaces its key. The key is returned once and only its hash is kept. */
  async issueKey(ctx: Ctx) {
    const key = `zg_${randomBytes(24).toString("base64url")}`;
    const data = { keyHash: hash(key), keyHint: key.slice(-4) };
    return this.db.client.$transaction(async (tx) => {
      const existing = await tx.adLeadConnection.findUnique({ where: { organisationId_platform: { organisationId: ctx.organisationId, platform: "GOOGLE_ADS" } }, select: { id: true } });
      const row = await tx.adLeadConnection.upsert({
        where: { organisationId_platform: { organisationId: ctx.organisationId, platform: "GOOGLE_ADS" } },
        create: { organisationId: ctx.organisationId, platform: "GOOGLE_ADS", sourceName: "Google Ads", ...data },
        update: data,
      });
      await tx.leadSource.createMany({ data: [{ organisationId: ctx.organisationId, name: row.sourceName, position: 100 }], skipDuplicates: true });
      await this.audit.record(ctx, { action: existing ? "ad_connection.key_rotated" : "ad_connection.created", objectType: "AdLeadConnection", objectId: row.id, metadata: { platform: "GOOGLE_ADS" } }, tx);
      return { ...view(row), key };
    });
  }

  async setActive(ctx: Ctx, input: unknown) {
    const { active } = parse(z.object({ active: z.boolean() }).strict(), input);
    const found = await this.db.client.adLeadConnection.findUnique({ where: { organisationId_platform: { organisationId: ctx.organisationId, platform: "GOOGLE_ADS" } }, select: { id: true } });
    if (!found) throw notConnected();
    const row = await this.db.client.adLeadConnection.update({ where: { id: found.id }, data: { active } });
    await this.audit.record(ctx, { action: active ? "ad_connection.resumed" : "ad_connection.paused", objectType: "AdLeadConnection", objectId: row.id, metadata: { platform: "GOOGLE_ADS" } });
    return view(row);
  }

  async disconnect(ctx: Ctx) {
    const found = await this.db.client.adLeadConnection.findUnique({ where: { organisationId_platform: { organisationId: ctx.organisationId, platform: "GOOGLE_ADS" } }, select: { id: true } });
    if (!found) return;
    await this.db.client.$transaction(async (tx) => {
      await tx.adLeadConnection.delete({ where: { id: found.id } });
      await this.audit.record(ctx, { action: "ad_connection.removed", objectType: "AdLeadConnection", objectId: found.id, metadata: { platform: "GOOGLE_ADS" } }, tx);
    });
  }

  /**
   * A lead from a Google Ads lead form. Checked against the connection's key; test leads from the
   * "Send test data" button are acknowledged without creating anything; a lead ID is used once.
   */
  async receiveGoogle(connectionId: string, input: unknown) {
    const body = parse(GoogleLead, input);
    // System context: the connection ID in the URL is what identifies the organisation.
    const connection = await runAsSystem(() => this.db.client.adLeadConnection.findUnique({
      where: { id: connectionId },
      include: { organisation: { select: { id: true, status: true, deletedAt: true, featureOverrides: true, privacyNoticeUrl: true, privacyNoticeVersion: true } } },
    }));
    const org = connection?.organisation;
    if (!connection || !org || org.status !== "ACTIVE" || org.deletedAt) throw new NotFoundException();
    const given = Buffer.from(hash(body.google_key ?? ""), "hex"), expected = Buffer.from(connection.keyHash, "hex");
    if (!body.google_key || !timingSafeEqual(given, expected)) throw new ForbiddenException({ code: "AD_LEAD_KEY_INVALID", message: "The key does not match this connection" });
    if (!connection.active || !(await organisationFeatures(org.id, org.featureOverrides)).leadCapture) throw new ForbiddenException({ code: "AD_LEADS_OFF", message: "Lead intake is switched off for this organisation" });

    if (body.is_test) {
      await runAsSystem(() => this.db.client.adLeadConnection.update({ where: { id: connection.id }, data: { lastTestAt: new Date() } }));
      return { accepted: true, test: true };
    }
    const seen = await runAsSystem(() => this.db.client.adLeadReceipt.findUnique({ where: { connectionId_externalId: { connectionId: connection.id, externalId: body.lead_id } }, select: { id: true } }));
    if (seen) return { accepted: true, duplicate: true };
    const fields = googleLeadFields(body.user_column_data);
    if (!fields.phone && !fields.email) throw new BadRequestException({ code: "AD_LEAD_NO_CONTACT", message: "The lead has no phone number or email address" });
    try {
      // Ad attribution for reports and, later, scoring: campaign, ad group, ad, form and click IDs (no personal data).
      const id = (v: string | number | undefined) => (v === undefined ? undefined : String(v).slice(0, 64));
      const sourceDetail = Object.fromEntries(Object.entries({ platform: "google_ads", campaignId: id(body.campaign_id), adGroupId: id(body.adgroup_id), creativeId: id(body.creative_id), formId: id(body.form_id), gclid: body.gcl_id?.slice(0, 300) }).filter(([, v]) => v !== undefined)) as Record<string, string>;
      await this.crm.receiveLead(org, { ...fields, source: connection.sourceName, via: "google ads", sourceDetail, enquiryMessage: googleLeadAnswers(body.user_column_data) }, async (tx, leadId) => {
        await tx.adLeadReceipt.create({ data: { organisationId: org.id, connectionId: connection.id, externalId: body.lead_id, leadId } });
        await tx.adLeadConnection.update({ where: { id: connection.id }, data: { leadCount: { increment: 1 }, lastLeadAt: new Date() } });
      });
    } catch (e) {
      // The same lead delivered twice at once: the other delivery created it.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { accepted: true, duplicate: true };
      throw e;
    }
    return { accepted: true };
  }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/ad-leads")
export class AdLeadsController {
  constructor(private readonly ads: AdLeadsService) {}
  @Get() @RequirePermission("integrations.manage") list(@RequestCtx() ctx: Ctx) { return this.ads.list(ctx.organisationId); }
  @Post("google-ads/key") @RequirePermission("integrations.manage") @Throttle({ default: { limit: 10, ttl: 60_000 } }) issue(@RequestCtx() ctx: Ctx) { return this.ads.issueKey(ctx); }
  @Patch("google-ads") @RequirePermission("integrations.manage") setActive(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.ads.setActive(ctx, body); }
  @Delete("google-ads") @RequirePermission("integrations.manage") @HttpCode(204) async remove(@RequestCtx() ctx: Ctx) { await this.ads.disconnect(ctx); }
}

@Controller("public/ad-leads")
export class PublicAdLeadsController {
  constructor(private readonly ads: AdLeadsService) {}
  @Post("google-ads/:connectionId") @HttpCode(200) @Throttle({ default: { limit: 120, ttl: 60_000 } })
  google(@Param("connectionId", new ParseUUIDPipe({ errorHttpStatusCode: 404 })) id: string, @Body() body: unknown) { return this.ads.receiveGoogle(id, body); }
}
