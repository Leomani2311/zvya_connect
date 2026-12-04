// Database-level tenant isolation: PostgreSQL row-level security must hold even when a query
// has no organisationId filter (the application bug it exists to contain).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { prisma, rowLevelSecurityProblem, runAsSystem, runForTenant, runWithDbContext } from "@zyva/database";
import { cleanupTenants, createTenant, type Tenant } from "./fixtures.js";

let a: Tenant;
let b: Tenant;
let customerA: string;
let customerB: string;

before(async () => {
  const problem = await rowLevelSecurityProblem();
  assert.equal(problem, null, `${problem}\nThe tests need a database role that is held to row-level security.`);
  [a, b] = await Promise.all([createTenant("Alpha"), createTenant("Beta")]);
  customerA = (await runForTenant(a.organisationId, () => prisma.customer.create({ data: { organisationId: a.organisationId, fullName: "Alpha Patient" } }))).id;
  customerB = (await runForTenant(b.organisationId, () => prisma.customer.create({ data: { organisationId: b.organisationId, fullName: "Beta Patient" } }))).id;
});

after(async () => {
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("row-level security coverage", () => {
  test("every table with an organisationId column has forced row-level security and a policy", async () => {
    const tables = await runAsSystem(() => prisma.$queryRaw<Array<{ table: string; rls: boolean; forced: boolean; policies: bigint }>>`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'r'
        AND (c.relname = 'Organisation' OR EXISTS (
          SELECT 1 FROM pg_attribute att WHERE att.attrelid = c.oid AND att.attname = 'organisationId' AND NOT att.attisdropped))
      ORDER BY c.relname`);
    assert.ok(tables.length >= 25, `expected the tenant tables, found ${tables.length}`);
    const unprotected = tables.filter((t) => !t.rls || !t.forced || Number(t.policies) === 0).map((t) => t.table);
    assert.deepEqual(unprotected, [], "New tenant tables need a policy in a migration (see 20261204140000_row_level_security)");
  });
});

describe("tenant context", () => {
  test("an unfiltered query sees only the current organisation's rows", async () => {
    const seenByA = await runForTenant(a.organisationId, () => prisma.customer.findMany({ select: { id: true, organisationId: true } }));
    assert.ok(seenByA.some((c) => c.id === customerA));
    assert.ok(seenByA.every((c) => c.organisationId === a.organisationId), "rows of another organisation were visible");
  });

  test("raw SQL is filtered too", async () => {
    const rows = await runForTenant(a.organisationId, () => prisma.$queryRaw<Array<{ organisationId: string }>>`SELECT "organisationId" FROM "Customer"`);
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.organisationId === a.organisationId));
  });

  test("another organisation's row cannot be read by id", async () => {
    const found = await runForTenant(a.organisationId, () => prisma.customer.findUnique({ where: { id: customerB } }));
    assert.equal(found, null);
  });

  test("another organisation's row cannot be updated or deleted", async () => {
    const updated = await runForTenant(a.organisationId, () => prisma.customer.updateMany({ where: { id: customerB }, data: { fullName: "Hijacked" } }));
    const deleted = await runForTenant(a.organisationId, () => prisma.customerTag.deleteMany({ where: { customerId: customerB } }));
    assert.equal(updated.count, 0);
    assert.equal(deleted.count, 0);
    const stillB = await runForTenant(b.organisationId, () => prisma.customer.findUnique({ where: { id: customerB } }));
    assert.equal(stillB?.fullName, "Beta Patient");
  });

  test("rows cannot be written into another organisation", async () => {
    await assert.rejects(runForTenant(a.organisationId, () => prisma.customer.create({ data: { organisationId: b.organisationId, fullName: "Planted" } })), /row-level security/);
    await assert.rejects(
      runForTenant(a.organisationId, () => prisma.$executeRaw`UPDATE "Customer" SET "organisationId" = ${b.organisationId}::uuid WHERE "id" = ${customerA}::uuid`),
      /row-level security/,
    );
  });

  test("interactive transactions keep the context", async () => {
    const ids = await runForTenant(a.organisationId, () => prisma.$transaction(async (tx) => (await tx.customer.findMany({ select: { organisationId: true } })).map((c) => c.organisationId)));
    assert.ok(ids.length > 0);
    assert.ok(ids.every((id) => id === a.organisationId));
  });

  test("with no context, tenant tables are empty and reject writes", async () => {
    const rows = await runWithDbContext({}, () => prisma.customer.findMany({ where: { id: { in: [customerA, customerB] } } }));
    assert.deepEqual(rows, []);
    await assert.rejects(runWithDbContext({}, () => prisma.customer.create({ data: { organisationId: a.organisationId, fullName: "No context" } })));
    // Outside any runWithDbContext() call as well.
    assert.equal(await prisma.customer.count({ where: { id: { in: [customerA, customerB] } } }), 0);
  });

  test("system context sees every organisation", async () => {
    const rows = await runAsSystem(() => prisma.customer.findMany({ where: { id: { in: [customerA, customerB] } } }));
    assert.equal(rows.length, 2);
  });
});

describe("memberships and organisations", () => {
  test("a signed-in user sees their own memberships across organisations, not other people's", async () => {
    const rows = await runWithDbContext({ userId: a.userId }, () => prisma.membership.findMany({ where: { organisationId: { in: [a.organisationId, b.organisationId] } } }));
    assert.deepEqual(rows.map((m) => m.userId), [a.userId]);
  });

  test("a signed-in user sees only organisations they belong to", async () => {
    const rows = await runWithDbContext({ userId: a.userId }, () => prisma.organisation.findMany({ where: { id: { in: [a.organisationId, b.organisationId] } }, select: { id: true } }));
    assert.deepEqual(rows.map((o) => o.id), [a.organisationId]);
  });

  test("a user cannot add themselves to another organisation", async () => {
    await assert.rejects(runWithDbContext({ userId: a.userId, organisationId: a.organisationId }, () =>
      prisma.membership.create({ data: { organisationId: b.organisationId, userId: a.userId, role: "OWNER", status: "ACTIVE" } })));
  });
});

describe("concurrent requests", () => {
  // Prisma batches findUnique calls made in the same tick; each must still run in its own caller's context.
  test("findUnique calls from different organisations in the same tick each see their own rows", async () => {
    const calls = Array.from({ length: 40 }, (_, i) => {
      const tenant = i % 2 ? a : b;
      const own = i % 2 ? customerA : customerB;
      const other = i % 2 ? customerB : customerA;
      return Promise.all([
        runForTenant(tenant.organisationId, () => prisma.customer.findUnique({ where: { id: own }, select: { id: true } })),
        runForTenant(tenant.organisationId, () => prisma.customer.findUnique({ where: { id: other }, select: { id: true } })),
      ]).then(([ownRow, otherRow]) => ({ ok: ownRow?.id === own, leaked: otherRow !== null }));
    });
    const results = await Promise.all(calls);
    assert.equal(results.filter((r) => !r.ok).length, 0, "a findUnique ran in another request's context and missed its own row");
    assert.equal(results.filter((r) => r.leaked).length, 0, "a findUnique saw another organisation's row");
  });

  test("batch transactions from different organisations in the same tick keep their context", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => {
      const tenant = i % 2 ? a : b;
      return runForTenant(tenant.organisationId, () => prisma.$transaction([prisma.customer.findMany({ select: { organisationId: true } })]))
        .then(([rows]) => rows.length > 0 && rows.every((r) => r.organisationId === tenant.organisationId));
    }));
    assert.ok(results.every(Boolean));
  });
});
