// Test fixtures. Run with `pnpm test` (root). Tests are compiled with tsc together with src/
// (into test-dist/) because Nest's dependency injection needs tsc's decorator metadata.
import { randomUUID } from "node:crypto";
import { prisma, runAsSystem, type MembershipRole } from "@zyva/database";
import { createOrganisationDefaults } from "../src/modules/core/defaults.js";
import { newToken } from "../src/modules/core/tokens.js";

export type Tenant = {
  label: string;
  organisationId: string;
  userId: string;
  branchId: string;
  /** Cookie header for the owner's session. */
  cookie: string;
};

const created = { organisationIds: new Set<string>(), userIds: new Set<string>() };

/** An organisation with an owner who has a signed-in session, plus default pipeline, stages and sources. */
export async function createTenant(label: string): Promise<Tenant> {
  const { token, tokenHash } = newToken();
  const email = `rls-test+${randomUUID()}@example.test`;
  return runAsSystem(() => prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, emailNormalized: email, fullName: `${label} Owner`, passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() } });
    const organisation = await tx.organisation.create({ data: { name: `${label} Clinic (test)` } });
    created.organisationIds.add(organisation.id);
    created.userIds.add(user.id);
    await tx.membership.create({ data: { organisationId: organisation.id, userId: user.id, role: "OWNER", status: "ACTIVE" } });
    const branch = await tx.branch.create({ data: { organisationId: organisation.id, name: "Main branch" } });
    await createOrganisationDefaults(tx, organisation.id);
    await tx.session.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
    return { label, organisationId: organisation.id, userId: user.id, branchId: branch.id, cookie: `zyva_session=${token}` };
  }));
}

/** Another signed-in member of an existing organisation, with a built-in or custom role. */
export async function createMember(tenant: Tenant, role: MembershipRole, customRoleId?: string) {
  const { token, tokenHash } = newToken();
  const email = `rls-test+${randomUUID()}@example.test`;
  return runAsSystem(() => prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, emailNormalized: email, fullName: `${tenant.label} ${role.toLowerCase()}`, passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() } });
    created.userIds.add(user.id);
    const membership = await tx.membership.create({ data: { organisationId: tenant.organisationId, userId: user.id, role, customRoleId: customRoleId ?? null, status: "ACTIVE" } });
    await tx.session.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
    return { ...tenant, label: `${tenant.label} ${role}`, userId: user.id, membershipId: membership.id, email, cookie: `zyva_session=${token}` };
  }));
}

/** Records an organisation created by a test some other way (e.g. through the API) so cleanup removes it. */
export function trackOrganisation(organisationId: string) { created.organisationIds.add(organisationId); }
export function trackUser(userId: string) { created.userIds.add(userId); }

// Children before parents (foreign keys are ON DELETE RESTRICT).
const TENANT_TABLES = [
  "AuditLog", "LeadEvent", "Message", "Campaign", "MessageTemplate", "Appointment", "FollowUpTask",
  "ConsentRecord", "CustomerTag", "Tag", "Lead", "Customer", "LeadStage", "Pipeline", "LeadSource",
  "CustomFieldDefinition", "AutomationRule", "SourceSpend", "ChannelConfig", "WebhookEndpoint", "ApiKey",
  "ShiftAssignment", "Shift", "Membership", "Role", "TeamCategory", "Branch", "IntegrationEvent",
];

/** Deletes everything the tests created, so they can run against a development database. */
export async function cleanupTenants() {
  const userIds = [...created.userIds];
  if (!created.organisationIds.size && !userIds.length) return;
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    // Also organisations a test user created through the API, even if the test failed before tracking them.
    const memberships = await tx.membership.findMany({ where: { userId: { in: userIds }, role: "OWNER" }, select: { organisationId: true } });
    const organisationIds = [...new Set([...created.organisationIds, ...memberships.map((m) => m.organisationId)])];
    for (const table of TENANT_TABLES) {
      await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "organisationId" = ANY($1::uuid[])`, organisationIds);
    }
    await tx.$executeRawUnsafe(`DELETE FROM "Organisation" WHERE "id" = ANY($1::uuid[])`, organisationIds);
    await tx.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1::uuid[])`, userIds);
  }, { timeout: 30_000 }));
  created.organisationIds.clear();
  created.userIds.clear();
}
