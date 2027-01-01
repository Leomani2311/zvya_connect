import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { Prisma } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { decryptSecret, encryptSecret } from "../core/crypto.js";
import { DatabaseService } from "../core/database.service.js";
import { RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { parse } from "../core/validation.js";
import { CrmModule } from "../crm/crm.module.js";
import { CrmService } from "../crm/crm.service.js";
import { checkKey, getPlace, PLACE_ID, PlacesError, placesHttpError, searchPlaces, type Place } from "./places.js";

// Prospecting (docs/LEAD_GENERATION.md, G1): find businesses on Google Maps with the business's own key,
// save them to lists, work through them, and turn them into leads. Only Google's place ID is stored;
// names, phones and addresses are fetched live, and become the business's own data only when a team
// member confirms them on conversion.

/** Most prospects one list holds. */
export const LIST_LIMIT = 1000;
/** Prospects shown (and looked up on Google) per page of a list. */
const PAGE = 25;
const SOURCE = "Google Maps";

const notConnected = () => new ConflictException({ code: "MAPS_NOT_CONNECTED", message: "Add a Google Maps key in Prospecting settings first" });
const listNotFound = () => new NotFoundException({ code: "PROSPECT_LIST_NOT_FOUND", message: "That prospect list no longer exists" });
const prospectNotFound = () => new NotFoundException({ code: "PROSPECT_NOT_FOUND", message: "That prospect no longer exists" });
const nameTaken = () => new ConflictException({ code: "PROSPECT_LIST_NAME_TAKEN", message: "There's already a list with that name" });
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

const KeyInput = z.object({ apiKey: z.string().trim().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/, "That doesn't look like a Google API key") });
const SearchInput = z.object({ query: z.string().trim().min(2).max(200), pageToken: z.string().max(2000).optional() });
const ListInput = z.object({ name: z.string().trim().min(1).max(120) });
const AddInput = z.object({ placeIds: z.array(z.string().regex(PLACE_ID, "Not a Google place ID")).min(1).max(20) });
const UpdateInput = z.object({
  status: z.enum(["NEW", "CONTACTED", "NOT_INTERESTED"]).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  ownerUserId: z.uuid().nullable().optional(),
});
const ListQuery = z.object({ status: z.enum(["NEW", "CONTACTED", "NOT_INTERESTED", "CONVERTED"]).optional(), page: z.coerce.number().int().min(1).max(LIST_LIMIT / PAGE).default(1) });

@Injectable()
export class ProspectingService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly crm: CrmService) {}

  // ---- Google Maps key ----

  async connection(organisationId: string) {
    const row = await this.db.client.placesConnection.findUnique({ where: { organisationId }, select: { keyHint: true, requestCount: true, lastUsedAt: true, updatedAt: true } });
    return row ? { connected: true, ...row } : { connected: false };
  }

  /** Saves the key after Google accepts a test request. The key itself is never returned. */
  async connect(ctx: Ctx, input: unknown) {
    const { apiKey } = parse(KeyInput, input);
    try { await checkKey(apiKey); }
    catch (e) { if (e instanceof PlacesError) throw placesHttpError(e.reason); throw e; }
    const data = { keyEnc: encryptSecret("maps-api-key", apiKey), keyHint: apiKey.slice(-4) };
    const existed = await this.db.client.placesConnection.findUnique({ where: { organisationId: ctx.organisationId }, select: { id: true } });
    const row = await this.db.client.placesConnection.upsert({ where: { organisationId: ctx.organisationId }, create: { organisationId: ctx.organisationId, ...data, requestCount: 1, lastUsedAt: new Date() }, update: { ...data, requestCount: { increment: 1 }, lastUsedAt: new Date() } });
    await this.audit.record(ctx, { action: existed ? "prospecting.key_replaced" : "prospecting.key_added", objectType: "PlacesConnection", objectId: row.id, metadata: { keyHint: data.keyHint } });
    return this.connection(ctx.organisationId);
  }

  async disconnect(ctx: Ctx) {
    const row = await this.db.client.placesConnection.findUnique({ where: { organisationId: ctx.organisationId }, select: { id: true } });
    if (!row) return;
    await this.db.client.placesConnection.delete({ where: { id: row.id } });
    await this.audit.record(ctx, { action: "prospecting.key_removed", objectType: "PlacesConnection", objectId: row.id });
  }

  /** Runs a Google call with the business's key, counting it. */
  private async withKey<T>(organisationId: string, work: (key: string) => Promise<T>, calls = 1): Promise<T> {
    const row = await this.db.client.placesConnection.findUnique({ where: { organisationId }, select: { id: true, keyEnc: true } });
    if (!row) throw notConnected();
    const key = decryptSecret("maps-api-key", row.keyEnc);
    try { return await work(key); }
    catch (e) { if (e instanceof PlacesError) throw placesHttpError(e.reason); throw e; }
    finally { await this.db.client.placesConnection.updateMany({ where: { id: row.id }, data: { requestCount: { increment: calls }, lastUsedAt: new Date() } }); }
  }

  // ---- Search ----

  /** Live results from Google, each marked with the lists it's already saved to. */
  async search(ctx: Ctx, input: unknown) {
    const { query, pageToken } = parse(SearchInput, input);
    const { places, nextPageToken } = await this.withKey(ctx.organisationId, (key) => searchPlaces(key, query, pageToken));
    const saved = places.length ? await this.db.client.prospect.findMany({ where: { organisationId: ctx.organisationId, placeId: { in: places.map((p) => p.placeId) } }, select: { placeId: true, list: { select: { id: true, name: true } } } }) : [];
    return {
      results: places.map((p) => ({ ...p, savedTo: saved.filter((s) => s.placeId === p.placeId).map((s) => s.list) })),
      nextPageToken, attribution: "Google Maps",
    };
  }

  // ---- Lists ----

  async lists(organisationId: string) {
    const [lists, counts] = await Promise.all([
      this.db.client.prospectList.findMany({ where: { organisationId }, orderBy: { createdAt: "desc" }, select: { id: true, name: true, createdAt: true } }),
      this.db.client.prospect.groupBy({ by: ["listId", "status"], where: { organisationId }, _count: { _all: true } }),
    ]);
    return lists.map((l) => {
      const mine = counts.filter((c) => c.listId === l.id);
      const by = (s: string) => mine.find((c) => c.status === s)?._count._all ?? 0;
      return { ...l, total: mine.reduce((n, c) => n + c._count._all, 0), new: by("NEW"), contacted: by("CONTACTED"), notInterested: by("NOT_INTERESTED"), converted: by("CONVERTED") };
    });
  }

  async createList(ctx: Ctx, input: unknown) {
    const { name } = parse(ListInput, input);
    try {
      const list = await this.db.client.prospectList.create({ data: { organisationId: ctx.organisationId, name }, select: { id: true, name: true, createdAt: true } });
      await this.audit.record(ctx, { action: "prospect_list.created", objectType: "ProspectList", objectId: list.id });
      return list;
    } catch (e) { if (isUnique(e)) throw nameTaken(); throw e; }
  }

  async renameList(ctx: Ctx, listId: string, input: unknown) {
    const { name } = parse(ListInput, input);
    await this.findList(ctx.organisationId, listId);
    try { return await this.db.client.prospectList.update({ where: { organisationId_id: { organisationId: ctx.organisationId, id: listId } }, data: { name }, select: { id: true, name: true, createdAt: true } }); }
    catch (e) { if (isUnique(e)) throw nameTaken(); throw e; }
  }

  /** Deletes the list and its prospects. Leads already made from them stay. */
  async deleteList(ctx: Ctx, listId: string) {
    await this.findList(ctx.organisationId, listId);
    await this.db.client.prospectList.delete({ where: { organisationId_id: { organisationId: ctx.organisationId, id: listId } } });
    await this.audit.record(ctx, { action: "prospect_list.deleted", objectType: "ProspectList", objectId: listId });
  }

  private async findList(organisationId: string, listId: string) {
    const list = await this.db.client.prospectList.findFirst({ where: { organisationId, id: listId }, select: { id: true, name: true } });
    if (!list) throw listNotFound();
    return list;
  }

  // ---- Prospects ----

  /** Adds places to a list; ones already in it are skipped. A list holds at most LIST_LIMIT. */
  async add(ctx: Ctx, listId: string, input: unknown) {
    const { placeIds } = parse(AddInput, input);
    const unique = [...new Set(placeIds)];
    return this.db.client.$transaction(async (tx) => {
      // Lock the list so two saves can't both pass the limit check.
      await tx.$queryRaw`SELECT id FROM "ProspectList" WHERE "organisationId" = ${ctx.organisationId}::uuid AND id = ${listId}::uuid FOR UPDATE`;
      const list = await tx.prospectList.findFirst({ where: { organisationId: ctx.organisationId, id: listId }, select: { id: true } });
      if (!list) throw listNotFound();
      const [count, existing] = await Promise.all([
        tx.prospect.count({ where: { organisationId: ctx.organisationId, listId } }),
        tx.prospect.findMany({ where: { organisationId: ctx.organisationId, listId, placeId: { in: unique } }, select: { placeId: true } }),
      ]);
      const fresh = unique.filter((id) => !existing.some((e) => e.placeId === id));
      if (count + fresh.length > LIST_LIMIT) throw new ConflictException({ code: "PROSPECT_LIST_FULL", message: `A list holds up to ${LIST_LIMIT} prospects: start another list`, limit: LIST_LIMIT, count });
      if (fresh.length) await tx.prospect.createMany({ data: fresh.map((placeId) => ({ organisationId: ctx.organisationId, listId, placeId, ownerUserId: ctx.userId })) });
      await this.audit.record(ctx, { action: "prospect_list.prospects_added", objectType: "ProspectList", objectId: listId, metadata: { added: fresh.length, skipped: unique.length - fresh.length } }, tx);
      return { added: fresh.length, alreadySaved: unique.length - fresh.length };
    });
  }

  /** A page of a list, with each place's name and address looked up live. If Google can't be reached, `place` is null. */
  async listProspects(ctx: Ctx, listId: string, query: unknown) {
    const { status, page } = parse(ListQuery, query);
    const list = await this.findList(ctx.organisationId, listId);
    const where = { organisationId: ctx.organisationId, listId, ...(status ? { status } : {}) };
    const [rows, total] = await Promise.all([
      this.db.client.prospect.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip: (page - 1) * PAGE, take: PAGE, select: { id: true, placeId: true, status: true, notes: true, contactedAt: true, leadId: true, convertedAt: true, createdAt: true, owner: { select: { id: true, fullName: true } } } }),
      this.db.client.prospect.count({ where }),
    ]);
    const connected = await this.db.client.placesConnection.findUnique({ where: { organisationId: ctx.organisationId }, select: { id: true } });
    let places = new Map<string, Place | null>();
    if (connected && rows.length) {
      places = await this.withKey(ctx.organisationId, async (key) => new Map(await Promise.all(rows.map(async (r) => {
        try { return [r.placeId, await getPlace(key, r.placeId, false)] as const; } catch { return [r.placeId, null] as const; }
      }))), rows.length);
    }
    return { list, page, pageSize: PAGE, total, connected: Boolean(connected), attribution: "Google Maps", prospects: rows.map((r) => ({ ...r, place: places.get(r.placeId) ?? null })) };
  }

  /** One prospect with full live details (phone, website), for calling and for confirming on conversion. */
  async prospect(ctx: Ctx, id: string) {
    const row = await this.findProspect(ctx.organisationId, id);
    const place = await this.withKey(ctx.organisationId, (key) => getPlace(key, row.placeId, true));
    return { ...row, place, attribution: "Google Maps" };
  }

  async update(ctx: Ctx, id: string, input: unknown) {
    const data = parse(UpdateInput, input);
    const row = await this.findProspect(ctx.organisationId, id);
    if (row.status === "CONVERTED" && data.status) throw new ConflictException({ code: "PROSPECT_CONVERTED", message: "This prospect is already a lead" });
    if (data.ownerUserId && !await this.db.client.membership.findFirst({ where: { organisationId: ctx.organisationId, userId: data.ownerUserId, status: "ACTIVE" }, select: { id: true } })) {
      throw new BadRequestException({ code: "OWNER_NOT_MEMBER", message: "The owner must be an active member of this organisation" });
    }
    const updated = await this.db.client.prospect.update({
      where: { organisationId_id: { organisationId: ctx.organisationId, id } },
      data: { ...data, ...(data.status === "CONTACTED" && !row.contactedAt ? { contactedAt: new Date() } : {}) },
      select: { id: true, status: true, notes: true, contactedAt: true, owner: { select: { id: true, fullName: true } } },
    });
    if (data.status && data.status !== row.status) await this.audit.record(ctx, { action: "prospect.status_changed", objectType: "Prospect", objectId: id, metadata: { from: row.status, to: data.status } });
    return updated;
  }

  async remove(ctx: Ctx, id: string) {
    await this.findProspect(ctx.organisationId, id);
    await this.db.client.prospect.delete({ where: { organisationId_id: { organisationId: ctx.organisationId, id } } });
    await this.audit.record(ctx, { action: "prospect.removed", objectType: "Prospect", objectId: id });
  }

  /**
   * Turns a prospect into a customer and lead, with the details a team member confirmed (typed or
   * checked against the live listing). Creating a lead also needs records.write.
   */
  async convert(ctx: Ctx, id: string, input: unknown) {
    if (!ctx.permissions?.includes("records.write")) throw new ForbiddenException({ code: "FORBIDDEN", message: "Your role can't create leads" });
    const row = await this.findProspect(ctx.organisationId, id);
    if (row.status === "CONVERTED") throw new ConflictException({ code: "PROSPECT_CONVERTED", message: "This prospect is already a lead", leadId: row.leadId });
    const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const created = await this.crm.quickLead(ctx, { ...body, source: SOURCE }, { sourceDetail: { platform: "google-maps", placeId: row.placeId, prospectListId: row.listId } });
    // Conditional, so a prospect converted meanwhile by someone else keeps its first lead.
    const claimed = await this.db.client.prospect.updateMany({ where: { organisationId: ctx.organisationId, id, status: { not: "CONVERTED" } }, data: { status: "CONVERTED", leadId: created.lead.id, convertedAt: new Date(), ...(row.contactedAt ? {} : { contactedAt: new Date() }) } });
    if (claimed.count) await this.audit.record(ctx, { action: "prospect.converted", objectType: "Prospect", objectId: id, metadata: { leadId: created.lead.id } });
    return { leadId: created.lead.id, customerId: created.customer.id, existingCustomer: created.existingCustomer };
  }

  private async findProspect(organisationId: string, id: string) {
    const row = await this.db.client.prospect.findFirst({ where: { organisationId, id }, select: { id: true, listId: true, placeId: true, status: true, notes: true, contactedAt: true, leadId: true, convertedAt: true, createdAt: true, owner: { select: { id: true, fullName: true } } } });
    if (!row) throw prospectNotFound();
    return row;
  }
}

const Id = new ParseUUIDPipe();

@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("prospecting")
@RequirePermission("prospects.manage")
@Controller("organisations/:organisationId/prospecting")
export class ProspectingController {
  constructor(private readonly prospecting: ProspectingService) {}
  @Get("connection") connection(@RequestCtx() ctx: Ctx) { return this.prospecting.connection(ctx.organisationId); }
  @Put("connection") @RequirePermission("integrations.manage") @Throttle({ default: { limit: 10, ttl: 60_000 } }) connect(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.prospecting.connect(ctx, body); }
  @Delete("connection") @RequirePermission("integrations.manage") @HttpCode(204) async disconnect(@RequestCtx() ctx: Ctx) { await this.prospecting.disconnect(ctx); }
  @Post("search") @HttpCode(200) @Throttle({ default: { limit: 30, ttl: 60_000 } }) search(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.prospecting.search(ctx, body); }
  @Get("lists") lists(@RequestCtx() ctx: Ctx) { return this.prospecting.lists(ctx.organisationId); }
  @Post("lists") createList(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.prospecting.createList(ctx, body); }
  @Patch("lists/:listId") renameList(@RequestCtx() ctx: Ctx, @Param("listId", Id) listId: string, @Body() body: unknown) { return this.prospecting.renameList(ctx, listId, body); }
  @Delete("lists/:listId") @HttpCode(204) async deleteList(@RequestCtx() ctx: Ctx, @Param("listId", Id) listId: string) { await this.prospecting.deleteList(ctx, listId); }
  @Get("lists/:listId/prospects") @Throttle({ default: { limit: 60, ttl: 60_000 } }) listProspects(@RequestCtx() ctx: Ctx, @Param("listId", Id) listId: string, @Query() query: unknown) { return this.prospecting.listProspects(ctx, listId, query); }
  @Post("lists/:listId/prospects") add(@RequestCtx() ctx: Ctx, @Param("listId", Id) listId: string, @Body() body: unknown) { return this.prospecting.add(ctx, listId, body); }
  @Get("prospects/:prospectId") @Throttle({ default: { limit: 60, ttl: 60_000 } }) prospect(@RequestCtx() ctx: Ctx, @Param("prospectId", Id) id: string) { return this.prospecting.prospect(ctx, id); }
  @Patch("prospects/:prospectId") update(@RequestCtx() ctx: Ctx, @Param("prospectId", Id) id: string, @Body() body: unknown) { return this.prospecting.update(ctx, id, body); }
  @Delete("prospects/:prospectId") @HttpCode(204) async remove(@RequestCtx() ctx: Ctx, @Param("prospectId", Id) id: string) { await this.prospecting.remove(ctx, id); }
  @Post("prospects/:prospectId/convert") convert(@RequestCtx() ctx: Ctx, @Param("prospectId", Id) id: string, @Body() body: unknown) { return this.prospecting.convert(ctx, id, body); }
}

@Module({ imports: [CrmModule], controllers: [ProspectingController], providers: [ProspectingService] })
export class ProspectingModule {}
