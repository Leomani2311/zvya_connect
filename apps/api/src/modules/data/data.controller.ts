import { Body, Controller, Get, HttpCode, Post, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { DataService } from "./data.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class DataController {
  constructor(private readonly data: DataService) {}

  @Post("customers/import/preview") @HttpCode(200) @RequirePermission("customers.import") @RequireFeature("importExport")
  async preview(@RequestCtx() ctx: Ctx, @Body() body: unknown) {
    const { ready: _ready, ...preview } = await this.data.previewImport(ctx.organisationId, body);
    return preview;
  }

  @Post("customers/import") @RequirePermission("customers.import") @RequireFeature("importExport")
  commit(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.data.commitImport(ctx, body); }

  @Get("customers/export") @RequirePermission("customers.export") @RequireFeature("importExport")
  async export(@RequestCtx() ctx: Ctx, @Res() res: Response) {
    const rows = await this.data.beginExport(ctx); // audited before anything is sent
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="zyva-customers-${date}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    // pipeline() waits when the client reads slowly (backpressure) and stops reading from the
    // database when the client disconnects.
    const body = Readable.from((async function* () { yield "﻿"; yield* rows; })()); // BOM so Excel reads UTF-8 names correctly
    await pipeline(body, res).catch(() => undefined); // a dropped download is recorded by the export itself
  }

  @Get("customers/duplicates")
  duplicates(@RequestCtx() ctx: Ctx) { return this.data.listDuplicates(ctx.organisationId); }

  @Post("customers/merge") @RequirePermission("customers.merge")
  merge(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.data.mergeCustomers(ctx, body); }

  @Get("audit-logs") @RequirePermission("audit.view")
  auditLogs(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.data.listAuditLogs(ctx.organisationId, query); }
}
