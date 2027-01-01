// Prospecting (G1): the Google Maps key, search, lists, the place-ID-only storage rule, conversion to a
// lead, the list limit, permissions, the feature switch and tenant isolation. Google is replaced by a fake.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { decryptSecret } from "../src/modules/core/crypto.js";
import { setPlacesTransport } from "../src/modules/prospecting/places.js";
import { LIST_LIMIT } from "../src/modules/prospecting/prospecting.controller.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.77.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;

type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string }, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { cookie: who.cookie, [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
function ok(result: Result) { assert.ok(result.status >= 200 && result.status < 300, `${result.status} ${result.text}`); return result.body; }
const p = (t: Tenant, rest: string) => `/organisations/${t.organisationId}/prospecting${rest}`;

// ---- A fake Google Places API ----
const GOOD_KEY = "AIzaTestKeyGood_0123456789abcd";
const BAD_KEY = "AIzaTestKeyBad__0123456789abcd";
const PLACES: Record<string, any> = {
  ChIJdental000001: { id: "ChIJdental000001", displayName: { text: "Sharma Dental Care" }, formattedAddress: "12 MG Road, Pune", primaryTypeDisplayName: { text: "Dentist" }, googleMapsUri: "https://maps.google.com/?cid=1", businessStatus: "OPERATIONAL", rating: 4.6, userRatingCount: 212, websiteUri: "https://sharmadental.example", nationalPhoneNumber: "020 2345 6789", internationalPhoneNumber: "+91 20 2345 6789", addressComponents: [{ longText: "Pune", types: ["locality", "political"] }] },
  ChIJdental000002: { id: "ChIJdental000002", displayName: { text: "Smile Studio" }, formattedAddress: "4 FC Road, Pune", primaryTypeDisplayName: { text: "Dentist" }, businessStatus: "CLOSED_TEMPORARILY" },
};
let googleDown = false;
const seen: Array<{ url: string; key: string | null; mask: string | null }> = [];
setPlacesTransport(async (url, init) => {
  const headers = init.headers as Record<string, string>;
  const key = headers["X-Goog-Api-Key"] ?? null;
  seen.push({ url, key, mask: headers["X-Goog-FieldMask"] ?? null });
  if (googleDown) throw new Error("connect ECONNREFUSED");
  if (key !== GOOD_KEY) return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid." } }, { status: 400 });
  if (url.endsWith("/places:searchText")) return Response.json({ places: Object.values(PLACES).map(({ nationalPhoneNumber, internationalPhoneNumber, addressComponents, ...rest }) => rest), nextPageToken: "page-2" });
  const id = decodeURIComponent(url.split("/places/")[1] ?? "");
  const mask = (headers["X-Goog-FieldMask"] ?? "").split(",");
  return PLACES[id] ? Response.json(Object.fromEntries(Object.entries(PLACES[id]).filter(([field]) => mask.includes(field)))) : Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
});

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { setPlacesTransport(null); await app.close(); await cleanupTenants(); });

async function connected(label: string) {
  const t = await createTenant(label);
  ok(await call(t, "PUT", p(t, "/connection"), { apiKey: GOOD_KEY }));
  return t;
}

describe("prospecting", () => {
  test("the Maps key: checked with Google, stored sealed, never returned; nothing works without it", async () => {
    const t = await createTenant("pr-key");
    const before = await call(t, "POST", p(t, "/search"), { query: "dentists in Pune" });
    assert.equal(before.status, 409); assert.equal(before.body.code, "MAPS_NOT_CONNECTED");
    const rejected = await call(t, "PUT", p(t, "/connection"), { apiKey: BAD_KEY });
    assert.equal(rejected.status, 502); assert.equal(rejected.body.code, "MAPS_REQUEST_FAILED"); assert.equal(rejected.body.reason, "KEY_REJECTED");
    assert.equal(ok(await call(t, "GET", p(t, "/connection"))).connected, false, "a rejected key is not saved");
    assert.equal((await call(t, "PUT", p(t, "/connection"), { apiKey: "short" })).body.code, "VALIDATION_ERROR");

    const saved = await call(t, "PUT", p(t, "/connection"), { apiKey: GOOD_KEY });
    ok(saved);
    assert.equal(saved.body.connected, true); assert.equal(saved.body.keyHint, "abcd");
    assert.ok(!saved.text.includes(GOOD_KEY), "the key is never sent back");
    assert.equal(seen.at(-1)!.mask, "places.id", "the check asks for IDs only");
    const row = await runAsSystem(() => prisma.placesConnection.findUniqueOrThrow({ where: { organisationId: t.organisationId } }));
    assert.ok(!row.keyEnc.includes(GOOD_KEY)); assert.equal(decryptSecret("maps-api-key", row.keyEnc), GOOD_KEY);
    assert.equal((await call(t, "DELETE", p(t, "/connection"))).status, 204);
    assert.equal(ok(await call(t, "GET", p(t, "/connection"))).connected, false);
    const actions = (await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, objectType: "PlacesConnection" }, orderBy: { createdAt: "asc" } }))).map((a) => a.action);
    assert.deepEqual(actions, ["prospecting.key_added", "prospecting.key_removed"]);
  });

  test("search, save to a list, work through it: only place IDs are stored, details come live", async () => {
    const t = await connected("pr-flow");
    const found = ok(await call(t, "POST", p(t, "/search"), { query: "dentists in Pune" }));
    assert.equal(found.results.length, 2); assert.equal(found.nextPageToken, "page-2"); assert.equal(found.attribution, "Google Maps");
    assert.equal(found.results[0].name, "Sharma Dental Care"); assert.equal(found.results[1].closed, true);
    assert.deepEqual(found.results[0].savedTo, []);

    const list = ok(await call(t, "POST", p(t, "/lists"), { name: "Pune dentists" }));
    assert.equal((await call(t, "POST", p(t, "/lists"), { name: "Pune dentists" })).body.code, "PROSPECT_LIST_NAME_TAKEN");
    assert.deepEqual(ok(await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000001", "ChIJdental000002", "ChIJdental000001"] })), { added: 2, alreadySaved: 0 });
    assert.deepEqual(ok(await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000001"] })), { added: 0, alreadySaved: 1 });
    assert.equal((await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["not a place/../id"] })).body.code, "VALIDATION_ERROR");
    assert.deepEqual(ok(await call(t, "POST", p(t, "/search"), { query: "dentists in Pune" })).results[0].savedTo, [{ id: list.id, name: "Pune dentists" }]);

    // Google's content is not in the database: only the place ID and the team's own fields.
    const rows = await runAsSystem(() => prisma.prospect.findMany({ where: { organisationId: t.organisationId } }));
    assert.equal(rows.length, 2);
    assert.ok(!JSON.stringify(rows).includes("Sharma") && !JSON.stringify(rows).includes("MG Road"));

    const page = ok(await call(t, "GET", p(t, `/lists/${list.id}/prospects`)));
    const first = page.prospects.find((x: any) => x.placeId === "ChIJdental000001");
    const second = page.prospects.find((x: any) => x.placeId === "ChIJdental000002");
    assert.equal(page.total, 2); assert.equal(first.place.name, "Sharma Dental Care");
    assert.equal(first.place.phone, undefined, "the list asks Google for the summary only");
    const opened = ok(await call(t, "GET", p(t, `/prospects/${first.id}`)));
    assert.equal(opened.place.phone, "020 2345 6789"); assert.equal(opened.place.city, "Pune");

    googleDown = true;
    try {
      const offline = ok(await call(t, "GET", p(t, `/lists/${list.id}/prospects`)));
      assert.ok(offline.prospects.every((x: any) => x.place === null), "the list still loads when Google can't be reached");
      const down = await call(t, "GET", p(t, `/prospects/${first.id}`));
      assert.equal(down.status, 502); assert.equal(down.body.reason, "UNAVAILABLE");
    } finally { googleDown = false; }

    const contacted = ok(await call(t, "PATCH", p(t, `/prospects/${first.id}`), { status: "CONTACTED", notes: "Call back after 4pm" }));
    assert.equal(contacted.status, "CONTACTED"); assert.ok(contacted.contactedAt);
    const lists = ok(await call(t, "GET", p(t, "/lists")));
    assert.deepEqual({ total: lists[0].total, new: lists[0].new, contacted: lists[0].contacted }, { total: 2, new: 1, contacted: 1 });
    assert.equal(ok(await call(t, "GET", p(t, `/lists/${list.id}/prospects?status=CONTACTED`))).total, 1);
    const usage = ok(await call(t, "GET", p(t, "/connection")));
    assert.ok(usage.requestCount >= 8, `Google requests are counted (${usage.requestCount})`);

    assert.equal((await call(t, "DELETE", p(t, `/prospects/${second.id}`))).status, 204);
    assert.equal((await call(t, "DELETE", p(t, `/lists/${list.id}`))).status, 204);
    assert.equal(await runAsSystem(() => prisma.prospect.count({ where: { organisationId: t.organisationId } })), 0);
  });

  test("converting makes a customer and lead from confirmed details, once", async () => {
    const t = await connected("pr-convert");
    const list = ok(await call(t, "POST", p(t, "/lists"), { name: "To call" }));
    ok(await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000001"] }));
    const [prospect] = ok(await call(t, "GET", p(t, `/lists/${list.id}/prospects`))).prospects;

    const noContact = await call(t, "POST", p(t, `/prospects/${prospect.id}/convert`), { fullName: "Dr. Sharma" });
    assert.equal(noContact.status, 400);
    assert.equal((await runAsSystem(() => prisma.prospect.findUniqueOrThrow({ where: { id: prospect.id } }))).status, "NEW", "a failed conversion changes nothing");

    const phone = `+91 98${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const made = ok(await call(t, "POST", p(t, `/prospects/${prospect.id}/convert`), { fullName: "Dr. Anil Sharma", phone, companyName: "Sharma Dental Care", city: "Pune", enquiryMessage: "Interested in a demo", source: "Walk-in" }));
    const lead = await runAsSystem(() => prisma.lead.findUniqueOrThrow({ where: { id: made.leadId }, include: { customer: true } }));
    assert.equal(lead.source, "Google Maps", "the source can't be overridden");
    assert.deepEqual(lead.sourceDetail, { platform: "google-maps", placeId: "ChIJdental000001", prospectListId: list.id });
    assert.equal(lead.customer.companyName, "Sharma Dental Care"); assert.equal(lead.enquiryMessage, "Interested in a demo");
    const after = await runAsSystem(() => prisma.prospect.findUniqueOrThrow({ where: { id: prospect.id } }));
    assert.equal(after.status, "CONVERTED"); assert.equal(after.leadId, made.leadId); assert.ok(after.contactedAt && after.convertedAt);

    const again = await call(t, "POST", p(t, `/prospects/${prospect.id}/convert`), { fullName: "Dr. Anil Sharma", phone });
    assert.equal(again.status, 409); assert.equal(again.body.code, "PROSPECT_CONVERTED");
    assert.equal((await call(t, "PATCH", p(t, `/prospects/${prospect.id}`), { status: "NEW" })).body.code, "PROSPECT_CONVERTED");
    ok(await call(t, "PATCH", p(t, `/prospects/${prospect.id}`), { notes: "Now a lead" }));
    assert.equal(await runAsSystem(() => prisma.lead.count({ where: { organisationId: t.organisationId, source: "Google Maps" } })), 1);
  });

  test("a list holds up to the limit", async () => {
    const t = await connected("pr-limit");
    const list = ok(await call(t, "POST", p(t, "/lists"), { name: "Big list" }));
    await runAsSystem(() => prisma.prospect.createMany({ data: Array.from({ length: LIST_LIMIT - 1 }, (_, i) => ({ organisationId: t.organisationId, listId: list.id, placeId: `ChIJbulk${String(i).padStart(6, "0")}` })) }));
    assert.deepEqual(ok(await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000001"] })), { added: 1, alreadySaved: 0 }, "the last place fits");
    const full = await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000002"] });
    assert.equal(full.status, 409); assert.equal(full.body.code, "PROSPECT_LIST_FULL"); assert.equal(full.body.limit, LIST_LIMIT);
    assert.deepEqual(ok(await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000001"] })), { added: 0, alreadySaved: 1 }, "re-saving a saved place is fine when full");
  });

  test("permissions, the feature switch and other organisations", async () => {
    const t = await connected("pr-perm");
    const other = await connected("pr-other");
    const list = ok(await call(t, "POST", p(t, "/lists"), { name: "Mine" }));
    ok(await call(t, "POST", p(t, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000001"] }));
    const [prospect] = ok(await call(t, "GET", p(t, `/lists/${list.id}/prospects`))).prospects;

    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    for (const [method, path, body] of [["POST", "/search", { query: "gyms" }], ["GET", "/lists"], ["GET", `/prospects/${prospect.id}`], ["POST", `/prospects/${prospect.id}/convert`, { fullName: "X", phone: "+91 9000000000" }]] as const) {
      assert.equal((await call(agent, method, p(t, path), body)).status, 403, `${method} ${path} needs prospects.manage`);
    }
    const marketer = await createMember(t, "MARKETING_MANAGER");
    ok(await call(marketer, "POST", p(t, "/search"), { query: "gyms" }));
    assert.equal((await call(marketer, "PUT", p(t, "/connection"), { apiKey: GOOD_KEY })).status, 403, "only integration managers change the key");

    const role = await runAsSystem(() => prisma.role.create({ data: { organisationId: t.organisationId, name: `Prospector ${randomUUID().slice(0, 6)}`, permissions: ["prospects.manage"] } }));
    const prospector = await createMember(t, "CUSTOM", role.id);
    ok(await call(prospector, "PATCH", p(t, `/prospects/${prospect.id}`), { status: "CONTACTED" }));
    const denied = await call(prospector, "POST", p(t, `/prospects/${prospect.id}/convert`), { fullName: "X", phone: "+91 9000000001" });
    assert.equal(denied.status, 403, "creating a lead also needs records.write");

    // Another organisation can't see or touch this one's lists or prospects, even with its own key.
    assert.equal((await call(other, "GET", p(other, `/lists/${list.id}/prospects`))).body.code, "PROSPECT_LIST_NOT_FOUND");
    assert.equal((await call(other, "POST", p(other, `/lists/${list.id}/prospects`), { placeIds: ["ChIJdental000002"] })).status, 404);
    assert.equal((await call(other, "PATCH", p(other, `/prospects/${prospect.id}`), { status: "NOT_INTERESTED" })).body.code, "PROSPECT_NOT_FOUND");
    assert.equal((await call(other, "POST", p(other, `/prospects/${prospect.id}/convert`), { fullName: "X", phone: "+91 9000000002" })).status, 404);
    assert.equal((await call(other, "DELETE", p(other, `/lists/${list.id}`))).status, 404);
    assert.equal((await call(other, "GET", p(t, "/lists"))).status, 403, "and can't use this organisation's routes");
    assert.deepEqual(ok(await call(other, "GET", p(other, "/lists"))), []);

    await runAsSystem(() => prisma.organisation.update({ where: { id: t.organisationId }, data: { featureOverrides: { prospecting: false } } }));
    assert.equal((await call(t, "GET", p(t, "/lists"))).status, 403);
    assert.equal((await call(t, "POST", p(t, "/search"), { query: "gyms" })).status, 403);
  });
});
