import { createHash } from "node:crypto";
import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Injectable, NotFoundException, Param, Put, Query, Res, StreamableFile, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { z } from "zod";
import { runAsSystem } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { organisationFeatures } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { parse } from "../core/validation.js";
import { cleanLogo, decodeBase64Image, LogoError } from "./logo.js";

const LogoInput = z.object({ image: z.string().min(1).max(800_000) }).strict();
const logoNotFound = () => new NotFoundException({ code: "LOGO_NOT_FOUND", message: "This organisation has no logo" });
type Stored = { contentType: string; data: Uint8Array; sha256: string; version: number };

@Injectable()
export class LogoService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** The logo's current version, or null: lets pages build a cacheable URL without fetching the image. */
  async version(organisationId: string) {
    const row = await this.db.client.organisationLogo.findUnique({ where: { organisationId }, select: { version: true } });
    return row?.version ?? null;
  }

  async get(organisationId: string): Promise<Stored> {
    const row = await this.db.client.organisationLogo.findUnique({ where: { organisationId }, select: { contentType: true, data: true, sha256: true, version: true } });
    if (!row) throw logoNotFound();
    return row;
  }

  /** Stores a new logo (PNG, JPEG or WebP, at most 512 KB) with its metadata removed. */
  async set(ctx: Ctx, input: unknown) {
    const { image } = parse(LogoInput, input);
    let clean;
    try { clean = cleanLogo(decodeBase64Image(image)); }
    catch (e) { if (e instanceof LogoError) throw new BadRequestException({ code: e.code, message: e.message }); throw e; }
    const sha256 = createHash("sha256").update(clean.data).digest("hex");
    const data = new Uint8Array(clean.data);
    return this.db.client.$transaction(async (tx) => {
      const row = await tx.organisationLogo.upsert({
        where: { organisationId: ctx.organisationId },
        create: { organisationId: ctx.organisationId, contentType: clean.contentType, data, byteSize: data.length, sha256, updatedByUserId: ctx.userId },
        update: { contentType: clean.contentType, data, byteSize: data.length, sha256, updatedByUserId: ctx.userId, version: { increment: 1 } },
        select: { version: true, contentType: true, byteSize: true, updatedAt: true },
      });
      await this.audit.record(ctx, { action: "organisation.logo_updated", objectType: "Organisation", objectId: ctx.organisationId,
        metadata: { version: row.version, contentType: row.contentType, byteSize: row.byteSize, width: clean.width, height: clean.height } }, tx);
      return { ...row, width: clean.width, height: clean.height };
    });
  }

  async remove(ctx: Ctx) {
    await this.db.client.$transaction(async (tx) => {
      const { count } = await tx.organisationLogo.deleteMany({ where: { organisationId: ctx.organisationId } });
      if (count) await this.audit.record(ctx, { action: "organisation.logo_removed", objectType: "Organisation", objectId: ctx.organisationId, metadata: {} }, tx);
    });
  }

  /** The logo for a public enquiry form, found by its public key. A switched-off form has no logo either. */
  async forPublicForm(publicKey: string): Promise<Stored> {
    if (!z.uuid().safeParse(publicKey).success) throw logoNotFound();
    // System context: the public key is what identifies the organisation.
    const organisation = await runAsSystem(() => this.db.client.organisation.findFirst({
      where: { publicLeadKey: publicKey, status: "ACTIVE", deletedAt: null }, select: { id: true, featureOverrides: true },
    }));
    if (!organisation || !(await organisationFeatures(organisation.id, organisation.featureOverrides)).leadCapture) throw logoNotFound();
    const row = await runAsSystem(() => this.db.client.organisationLogo.findUnique({ where: { organisationId: organisation.id }, select: { contentType: true, data: true, sha256: true, version: true } }));
    if (!row) throw logoNotFound();
    return row;
  }
}

/**
 * Sends the image. Served with its own type, nosniff (helmet) and a CSP that allows nothing, so it
 * can only ever be shown as an image. A URL carrying the current version (?v=) is cached for good.
 */
function sendImage(response: Response, logo: Stored, v: string | undefined, ifNoneMatch: string | undefined, embed: "same-site" | "cross-origin", scope: "private" | "public") {
  const etag = `"${logo.sha256}"`;
  response.setHeader("ETag", etag);
  response.setHeader("Cache-Control", v === String(logo.version) ? `${scope}, max-age=31536000, immutable` : `${scope}, no-cache`);
  response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  response.setHeader("Cross-Origin-Resource-Policy", embed);
  if (ifNoneMatch === etag) { response.status(304); return undefined; }
  return new StreamableFile(Buffer.from(logo.data), { type: logo.contentType, length: logo.data.length, disposition: "inline" });
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/logo")
export class LogoController {
  constructor(private readonly logos: LogoService) {}

  @Get()
  async get(@RequestCtx() ctx: Ctx, @Query("v") v: string | undefined, @Headers("if-none-match") inm: string | undefined, @Res({ passthrough: true }) response: Response) {
    return sendImage(response, await this.logos.get(ctx.organisationId), v, inm, "same-site", "private");
  }

  @Put() @RequirePermission("settings.manage") @Throttle({ default: { limit: 20, ttl: 60_000 } })
  set(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.logos.set(ctx, body); }

  @Delete() @RequirePermission("settings.manage") @HttpCode(204)
  async remove(@RequestCtx() ctx: Ctx) { await this.logos.remove(ctx); }
}

@Controller("public/lead-capture")
export class PublicLogoController {
  constructor(private readonly logos: LogoService) {}

  @Get(":key/logo") @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async get(@Param("key") key: string, @Query("v") v: string | undefined, @Headers("if-none-match") inm: string | undefined, @Res({ passthrough: true }) response: Response) {
    return sendImage(response, await this.logos.forPublicForm(key), v, inm, "cross-origin", "public");
  }
}
