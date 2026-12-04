import { Body, Controller, Get, HttpCode, Post, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { RequireRoles } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { DataService } from "./data.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class DataController {
  constructor(private readonly data: DataService) {}

  @Post("customers/import/preview") @HttpCode(200) @RequireRoles(["OWNER", "ADMIN", "MARKETING_MANAGER"])
  async preview(@RequestCtx() ctx: Ctx, @Body() body: unknown) {
    const { ready: _ready, ...preview } = await this.data.previewImport(ctx.organisationId, body);
    return preview;
  }

  @Post("customers/import") @RequireRoles(["OWNER", "ADMIN", "MARKETING_MANAGER"])
  commit(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.data.commitImport(ctx, body); }

  @Get("customers/export") @RequireRoles(["OWNER", "ADMIN", "ANALYST"])
  async export(@RequestCtx() ctx: Ctx, @Res() res: Response) {
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="zyva-customers-${date}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    res.write("﻿"); // BOM so Excel reads UTF-8 names correctly
    for await (const chunk of this.data.exportCustomers(ctx)) res.write(chunk);
    res.end();
  }

  @Get("customers/duplicates")
  duplicates(@RequestCtx() ctx: Ctx) { return this.data.listDuplicates(ctx.organisationId); }

  @Post("customers/merge") @RequireRoles(["OWNER", "ADMIN"])
  merge(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.data.mergeCustomers(ctx, body); }

  @Get("audit-logs") @RequireRoles(["OWNER", "ADMIN"])
  auditLogs(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.data.listAuditLogs(ctx.organisationId, query); }
}
