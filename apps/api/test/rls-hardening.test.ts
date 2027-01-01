// Phase 1A hardening: tenant isolation checked table by table, append-only audit and consent
// records, the startup self-check, role separation for cross-tenant work, and customer merges
// that keep consent evidence where it was given.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, rowLevelSecurityProblems, runAsSystem, runForTenant, withAppendOnlyLifted } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createTenant, populateEveryTable, type Tenant } from "./fixtures.js";

let a: Tenant;
let b: Tenant;
/** Every table with an organisationId column, read from the catalogue (so new tables are covered automatically). */
let tables: string[];
let app: INestApplication;
let baseUrl: string;

/** Thrown to roll a transaction back after checking what happened inside it. */
const PLATFORM_ONLY = new Set(["PlatformAdminScope", "OrganisationStatusChange", "OrganisationNote", "SubscriptionChange"]);

class Rollback extends Error { constructor(readonly value: unknown) { super("rollback"); } }
async function rolledBack<T>(work: () => Promise<unknown>): Promise<T> {
  try { await work(); } catch (e) { if (e instanceof Rollback) return e.value as T; throw e; }
  throw new Error("expected the transaction to roll back");
}
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const count = (sql: string, ...params: unknown[]) => prisma.$queryRawUnsafe<Array<{ n: number }>>(sql, ...params).then((r) => Number(r[0]?.n ?? 0));

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/organisations/${a.organisationId}${path}`, {
    method, headers: { cookie: a.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

before(async () => {
  const problems = await rowLevelSecurityProblems();
  assert.deepEqual(problems, [], "The tests need a database where row-level security is fully in place");
  [a, b] = await Promise.all([createTenant("Alpha"), createTenant("Beta")]);
  await Promise.all([populateEveryTable(a), populateEveryTable(b)]);
  tables = (await runAsSystem(() => prisma.$queryRaw<Array<{ name: string }>>`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind = 'r'
      AND EXISTS (SELECT 1 FROM pg_attribute att WHERE att.attrelid = c.oid AND att.attname = 'organisationId' AND NOT att.attisdropped)
    ORDER BY 1`)).map((t) => t.name)
    // Names an organisation but belongs to the platform: no tenant context reads or writes it at all
    // (platform_only policy; tested in platform.test.ts "platform tables").
    .filter((name) => !PLATFORM_ONLY.has(name));
  process.env.NODE_ENV = "development";
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("every tenant table, one by one", () => {
  test("the fixture put rows for both organisations in every table", async () => {
    assert.ok(tables.length >= 28, `expected the tenant tables, found ${tables.length}`);
    const empty: string[] = [];
    for (const t of tables) {
      for (const tenant of [a, b]) {
        if (!await runAsSystem(() => count(`SELECT count(*)::int AS n FROM ${ident(t)} WHERE "organisationId" = $1::uuid`, tenant.organisationId))) empty.push(`${t} (${tenant.label})`);
      }
    }
    assert.deepEqual(empty, [], "populateEveryTable() must cover new tenant tables");
  });

  test("SELECT: another organisation's rows are invisible, even when asked for by organisationId", async () => {
    const leaks: string[] = [];
    for (const t of tables) {
      const [other, all, own] = await runForTenant(a.organisationId, () => Promise.all([
        count(`SELECT count(*)::int AS n FROM ${ident(t)} WHERE "organisationId" = $1::uuid`, b.organisationId),
        count(`SELECT count(*)::int AS n FROM ${ident(t)}`),
        count(`SELECT count(*)::int AS n FROM ${ident(t)} WHERE "organisationId" = $1::uuid`, a.organisationId),
      ]));
      if (other !== 0 || all !== own) leaks.push(t);
    }
    assert.deepEqual(leaks, []);
  });

  test("UPDATE and DELETE cannot reach another organisation's rows", async () => {
    const touched: string[] = [];
    for (const t of tables) {
      const [updated, deleted] = await rolledBack<[number, number]>(() => runForTenant(a.organisationId, () => prisma.$transaction(async (tx) => {
        const u = await tx.$executeRawUnsafe(`UPDATE ${ident(t)} SET "organisationId" = "organisationId" WHERE "organisationId" = $1::uuid`, b.organisationId);
        const d = await tx.$executeRawUnsafe(`DELETE FROM ${ident(t)} WHERE "organisationId" = $1::uuid`, b.organisationId);
        throw new Rollback([u, d]);
      })));
      if (updated || deleted) touched.push(`${t} (updated ${updated}, deleted ${deleted})`);
    }
    assert.deepEqual(touched, []);
  });

  test("INSERT: a row carrying another organisation's id is refused", async () => {
    const accepted: string[] = [];
    for (const t of tables) {
      const [row] = await runAsSystem(() => prisma.$queryRawUnsafe<Array<{ row: Record<string, unknown> }>>(
        `SELECT to_jsonb(x) AS row FROM ${ident(t)} x WHERE "organisationId" = $1::uuid LIMIT 1`, b.organisationId));
      assert.ok(row, `no row of B in ${t}`);
      const copy = { ...row.row, ...("id" in row.row ? { id: randomUUID() } : {}) };
      try {
        await runForTenant(a.organisationId, () => prisma.$executeRawUnsafe(
          `INSERT INTO ${ident(t)} SELECT * FROM jsonb_populate_record(NULL::${ident(t)}, $1::jsonb)`, JSON.stringify(copy)));
        accepted.push(t);
      } catch (e) {
        if (!/row-level security/i.test(String((e as Error).message))) accepted.push(`${t} (failed for another reason: ${(e as Error).message.split("\n")[0]})`);
      }
    }
    assert.deepEqual(accepted, []);
  });

  test("inside one interactive transaction, and for parallel requests from both organisations", async () => {
    const perTenant = (me: Tenant, other: Tenant) => runForTenant(me.organisationId, () => prisma.$transaction(async (tx) => {
      const seen: string[] = [];
      for (const t of tables) {
        const rows = await tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${ident(t)} WHERE "organisationId" = $1::uuid`, other.organisationId);
        if (Number(rows[0]?.n)) seen.push(t);
      }
      return seen;
    }, { timeout: 30_000 }));
    const results = await Promise.all([perTenant(a, b), perTenant(b, a), perTenant(a, b), perTenant(b, a)]);
    assert.deepEqual(results, [[], [], [], []]);
  });

  test("Organisation: another organisation cannot be read, changed or created", async () => {
    const [seen, updated] = await runForTenant(a.organisationId, () => Promise.all([
      count(`SELECT count(*)::int AS n FROM "Organisation" WHERE id = $1::uuid`, b.organisationId),
      prisma.$executeRawUnsafe(`UPDATE "Organisation" SET name = name WHERE id = $1::uuid`, b.organisationId),
    ]));
    assert.equal(seen, 0);
    assert.equal(updated, 0);
    await assert.rejects(runForTenant(a.organisationId, () => prisma.organisation.create({ data: { name: "Planted (test)" } })), /row-level security/);
  });
});

describe("append-only audit and consent records", () => {
  test("cannot be changed, deleted or truncated, even in system context; new rows can still be added", async () => {
    const audit = await runForTenant(a.organisationId, () => prisma.auditLog.findFirstOrThrow({ where: { organisationId: a.organisationId } }));
    const consent = await runForTenant(a.organisationId, () => prisma.consentRecord.findFirstOrThrow({ where: { organisationId: a.organisationId } }));
    for (const run of [<T>(fn: () => Promise<T>) => runForTenant(a.organisationId, fn), runAsSystem]) {
      await assert.rejects(run(() => prisma.auditLog.update({ where: { id: audit.id }, data: { action: "tampered" } })), /append-only/);
      await assert.rejects(run(() => prisma.auditLog.delete({ where: { id: audit.id } })), /append-only/);
      await assert.rejects(run(() => prisma.consentRecord.update({ where: { id: consent.id }, data: { action: "WITHDRAWN" } })), /append-only/);
      await assert.rejects(run(() => prisma.consentRecord.deleteMany({ where: { id: consent.id } })), /append-only/);
    }
    // Inside a transaction that is always rolled back, so a broken trigger could not wipe anything.
    for (const table of ["AuditLog", "ConsentRecord"]) {
      await assert.rejects(runAsSystem(() => prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`TRUNCATE ${ident(table)}`);
        throw new Rollback("truncated");
      })), /append-only/);
    }
    // A withdrawal is recorded as a new row.
    await runForTenant(a.organisationId, () => prisma.consentRecord.create({ data: { organisationId: a.organisationId, customerId: consent.customerId, channel: "EMAIL", purpose: "Marketing messages", action: "WITHDRAWN", source: "Test", occurredAt: new Date() } }));
    assert.equal((await runForTenant(a.organisationId, () => prisma.auditLog.findUnique({ where: { id: audit.id } })))?.action, audit.action);
  });

  test("deleting a user keeps the records of what they did, without their id", async () => {
    const email = `rls-test+${randomUUID()}@example.test`;
    const user = await runAsSystem(() => prisma.user.create({ data: { email, emailNormalized: email, fullName: "Leaving user", passwordHash: "x" } }));
    const row = await runForTenant(a.organisationId, () => prisma.auditLog.create({ data: { organisationId: a.organisationId, actorUserId: user.id, action: "test.acted", objectType: "Customer" } }));
    await runAsSystem(() => prisma.user.delete({ where: { id: user.id } }));
    const after = await runForTenant(a.organisationId, () => prisma.auditLog.findUniqueOrThrow({ where: { id: row.id } }));
    assert.equal(after.actorUserId, null);
    assert.equal(after.action, "test.acted");
  });

  test("only the table owner can lift the rule, inside one transaction, and it is back afterwards", async () => {
    const audit = await runForTenant(a.organisationId, () => prisma.auditLog.findFirstOrThrow({ where: { organisationId: a.organisationId } }));
    const changed = await rolledBack<string>(() => runAsSystem(() => prisma.$transaction(async (tx) => {
      await withAppendOnlyLifted(tx, () => tx.auditLog.update({ where: { id: audit.id }, data: { action: "purge-test" } }));
      throw new Rollback((await tx.auditLog.findUniqueOrThrow({ where: { id: audit.id } })).action);
    })));
    assert.equal(changed, "purge-test");
    await assert.rejects(runAsSystem(() => prisma.auditLog.update({ where: { id: audit.id }, data: { action: "tampered" } })), /append-only/);
  });
});

describe("startup self-check", () => {
  test("reports nothing when every table is protected", async () => {
    assert.deepEqual(await rowLevelSecurityProblems(), []);
  });

  test("names a table whose row-level security is not forced and a disabled append-only trigger", async () => {
    const report = await rolledBack<string[]>(() => runAsSystem(() => prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "Tag" NO FORCE ROW LEVEL SECURITY`);
      await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER zyva_append_only`);
      throw new Rollback((await tx.$queryRaw<Array<{ problem: string }>>`SELECT problem FROM zyva_rls_report()`).map((r) => r.problem));
    })));
    assert.deepEqual(report.sort(), ['table "AuditLog": append-only trigger is missing or disabled', 'table "Tag": row-level security is not forced']);
    assert.deepEqual(await rowLevelSecurityProblems(), [], "the changes were rolled back");
  });

  test("production (strict) mode refuses a setup without role separation", async () => {
    const strict = await rowLevelSecurityProblems({ strict: true });
    assert.ok(strict.some((p) => p.startsWith("Production requires role separation")), strict.join("\n"));
  });
});

describe("role separation for cross-tenant work", () => {
  test("once role separation is on, the app.rls_bypass setting no longer lifts the policies", async (t) => {
    if (process.env.DATABASE_SYSTEM_URL) { t.skip("role separation is configured; the zyva_system login is tested by the startup check"); return; }
    const visible = await rolledBack<{ before: number; afterOn: number; forced: number }>(() => runAsSystem(() => prisma.$transaction(async (tx) => {
      const ids = [a.organisationId, b.organisationId];
      const before = await tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "Customer" WHERE "organisationId" = ANY($1::uuid[])`, ids);
      // What sql/roles.sql does to switch role separation on for a database.
      await tx.$executeRawUnsafe(`CREATE FUNCTION public.zyva_role_separation() RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true'`);
      const afterOn = await tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "Customer" WHERE "organisationId" = ANY($1::uuid[])`, ids);
      await tx.$executeRawUnsafe(`SELECT set_config('app.rls_bypass', 'on', true)`);
      const forced = await tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "Customer" WHERE "organisationId" = ANY($1::uuid[])`, ids);
      throw new Rollback({ before: Number(before[0]!.n), afterOn: Number(afterOn[0]!.n), forced: Number(forced[0]!.n) });
    })));
    assert.ok(visible.before >= 2, "system context sees both organisations while role separation is off");
    assert.deepEqual({ afterOn: visible.afterOn, forced: visible.forced }, { afterOn: 0, forced: 0 });
  });
});

describe("customer merges keep consent evidence", () => {
  test("consents stay on the merged customer's rows and still count for the kept customer", async () => {
    const source = `Merge ${randomUUID().slice(0, 6)}`;
    const kept = await call("POST", "/customers", { fullName: "Kept Customer", email: `kept-${randomUUID()}@example.test`, source });
    const duplicate = await call("POST", "/customers", { fullName: "Duplicate Customer", email: `dup-${randomUUID()}@example.test`, source });
    await call("POST", `/customers/${duplicate.id}/consents`, { channel: "EMAIL", purpose: "Marketing messages", action: "GRANTED", source: "Front desk", occurredAt: new Date().toISOString() });
    const template = await runForTenant(a.organisationId, () => prisma.messageTemplate.create({ data: { organisationId: a.organisationId, name: `Offer ${source}`, channel: "EMAIL", purpose: "MARKETING", body: "Offer" } }));
    const before = await call("POST", "/campaigns/preview", { templateId: template.id, audience: { sources: [source] } });
    assert.equal(before.eligible, 1, "only the duplicate has marketing consent before the merge");

    const merged = await call("POST", "/customers/merge", { primaryId: kept.id, duplicateIds: [duplicate.id] });
    assert.equal(merged.consentsLinked, 1);
    const rows = await runForTenant(a.organisationId, () => prisma.consentRecord.findMany({ where: { organisationId: a.organisationId, customerId: { in: [kept.id, duplicate.id] } } }));
    assert.deepEqual(rows.map((r) => r.customerId), [duplicate.id], "the consent row was not rewritten");
    const gone = await runForTenant(a.organisationId, () => prisma.customer.findUniqueOrThrow({ where: { id: duplicate.id } }));
    assert.equal(gone.mergedIntoId, kept.id);
    assert.ok(gone.deletedAt);

    const list = await call("GET", `/customers/${kept.id}/consents`);
    assert.deepEqual(list.map((r: { customerId: string }) => r.customerId), [duplicate.id]);
    const profile = await call("GET", `/customers/${kept.id}`);
    assert.equal(profile.consents.length, 1);
    const after = await call("POST", "/campaigns/preview", { templateId: template.id, audience: { sources: [source] } });
    assert.deepEqual({ matched: after.matched, eligible: after.eligible }, { matched: 1, eligible: 1 }, "the kept customer is eligible through the merged customer's consent");

    // Merging the kept customer onward carries the link: the consent then counts for the newest customer.
    const newest = await call("POST", "/customers", { fullName: "Newest Customer", email: `new-${randomUUID()}@example.test`, source });
    await call("POST", "/customers/merge", { primaryId: newest.id, duplicateIds: [kept.id] });
    const relinked = await runForTenant(a.organisationId, () => prisma.customer.findUniqueOrThrow({ where: { id: duplicate.id } }));
    assert.equal(relinked.mergedIntoId, newest.id);
    assert.equal((await call("GET", `/customers/${newest.id}/consents`)).length, 1);
  });
});
