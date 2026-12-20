import "reflect-metadata";
import * as argon2 from "argon2";
import { prisma, runAsSystem } from "@zyva/database";
import { DEFAULT_SOURCES, DEFAULT_STAGES } from "./modules/core/defaults.js";

// Two sign-in accounts in the same demo clinic, sharing one password:
// an owner (full access) and a staff member (sees the role restrictions).
const demoPassword = "ZyvaDemo!2026";
const demoSuperAdmin = { id: "00000000-0000-4000-8000-000000000008", email: "superadmin@zyvacare.com", fullName: "Zyva Demo Super Admin" };
const accounts = [
  { id: "00000000-0000-4000-8000-000000000002", email: "admin@zyvaconnect.com", fullName: "Zyva Demo Admin", role: "OWNER" },
  { id: "00000000-0000-4000-8000-000000000007", email: "demo@zyvaconnect.com", fullName: "Zyva Demo Staff", role: "SALES_MANAGER" },
] as const;
const ids = {
  organisation: "00000000-0000-4000-8000-000000000001",
  user: accounts[0].id,
  branch: "00000000-0000-4000-8000-000000000003",
  customer: "00000000-0000-4000-8000-000000000004",
  lead: "00000000-0000-4000-8000-000000000005",
  task: "00000000-0000-4000-8000-000000000006",
};

async function seedDemo() {
  if (process.env.NODE_ENV !== "development" || process.env.DEMO_LOGIN_ENABLED !== "true") {
    throw new Error("Demo seed is restricted to NODE_ENV=development with DEMO_LOGIN_ENABLED=true.");
  }
  const passwordHash = await argon2.hash(demoPassword, { type: argon2.argon2id });
  const now = new Date();
  // System context: seeding writes the organisation itself and spans tables before any tenant context exists.
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    await tx.organisation.upsert({
      where: { id: ids.organisation },
      create: { id: ids.organisation, name: "Zyva Demo Clinic", timezone: "Asia/Kolkata", industry: "Dental clinic" },
      update: { name: "Zyva Demo Clinic", status: "ACTIVE", deletedAt: null },
    });
    for (const account of accounts) {
      // Upsert by fixed id so re-seeding also renames an account whose email changed.
      await tx.user.upsert({
        where: { id: account.id },
        create: { id: account.id, email: account.email, emailNormalized: account.email, fullName: account.fullName, passwordHash, emailVerifiedAt: now },
        update: { email: account.email, emailNormalized: account.email, fullName: account.fullName, passwordHash, emailVerifiedAt: now, disabledAt: null },
      });
      await tx.membership.upsert({
        where: { organisationId_userId: { organisationId: ids.organisation, userId: account.id } },
        create: { organisationId: ids.organisation, userId: account.id, role: account.role, status: "ACTIVE" },
        update: { role: account.role, status: "ACTIVE" },
      });
    }
    // Platform demo access is created only by this seed, which is guarded to local development.
    // No organisation membership is needed for a platform admin.
    const platformUser = await tx.user.upsert({
      where: { emailNormalized: demoSuperAdmin.email },
      create: { ...demoSuperAdmin, emailNormalized: demoSuperAdmin.email, passwordHash, emailVerifiedAt: now },
      update: { email: demoSuperAdmin.email, emailNormalized: demoSuperAdmin.email, fullName: demoSuperAdmin.fullName, passwordHash, emailVerifiedAt: now, disabledAt: null, deletedAt: null },
    });
    await tx.platformAdmin.upsert({
      where: { userId: platformUser.id },
      create: { userId: platformUser.id, superAdmin: true, status: "ACTIVE" },
      update: { superAdmin: true, status: "ACTIVE", roleId: null },
    });
    const user = { id: ids.user };
    await tx.branch.upsert({
      where: { organisationId_id: { organisationId: ids.organisation, id: ids.branch } },
      create: { id: ids.branch, organisationId: ids.organisation, name: "Main branch", city: "Bengaluru" },
      update: { name: "Main branch", active: true },
    });
    const pipeline = await tx.pipeline.findFirst({ where: { organisationId: ids.organisation, isDefault: true } })
      ?? await tx.pipeline.create({ data: { organisationId: ids.organisation, name: "Sales pipeline", isDefault: true } });
    const stageRows = await Promise.all(DEFAULT_STAGES.map(({ key, name, outcome }, position) => tx.leadStage.upsert({
      where: { pipelineId_key: { pipelineId: pipeline.id, key } },
      create: { organisationId: ids.organisation, pipelineId: pipeline.id, key, name, position, outcome, isTerminal: outcome !== "OPEN" },
      update: { name, position, outcome, isTerminal: outcome !== "OPEN" },
    })));
    await Promise.all(DEFAULT_SOURCES.map((name, position) => tx.leadSource.upsert({
      where: { organisationId_name: { organisationId: ids.organisation, name } },
      create: { organisationId: ids.organisation, name, position }, update: {},
    })));
    const firstStage = stageRows.find((stage) => stage.key === "new_lead")!;
    await tx.customer.upsert({
      where: { organisationId_id: { organisationId: ids.organisation, id: ids.customer } },
      create: {
        id: ids.customer, organisationId: ids.organisation, branchId: ids.branch,
        fullName: "Aarav Mehta",
        email: "aarav@example.test", emailNormalized: "aarav@example.test", city: "Bengaluru",
        source: "Website", status: "PROSPECT",
      },
      update: { fullName: "Aarav Mehta", phone: null, phoneNormalized: null, branchId: ids.branch, deletedAt: null },
    });
    await tx.lead.upsert({
      where: { organisationId_id: { organisationId: ids.organisation, id: ids.lead } },
      create: {
        id: ids.lead, organisationId: ids.organisation, branchId: ids.branch, customerId: ids.customer,
        stageId: firstStage.id, assignedUserId: user.id, source: "Website", priority: "HIGH", status: "OPEN",
      },
      update: { stageId: firstStage.id, assignedUserId: user.id, status: "OPEN", deletedAt: null },
    });
    await tx.followUpTask.upsert({
      where: { organisationId_id: { organisationId: ids.organisation, id: ids.task } },
      create: {
        id: ids.task, organisationId: ids.organisation, branchId: ids.branch, customerId: ids.customer,
        leadId: ids.lead, assignedUserId: user.id, title: "Call back about website enquiry",
        dueAt: new Date(now.getTime() + 60 * 60 * 1000),
      },
      update: { title: "Call back about website enquiry", status: "OPEN", completedAt: null, dueAt: new Date(now.getTime() + 60 * 60 * 1000) },
    });
  }));
  process.stdout.write(`Demo accounts ready (organisation: Zyva Demo Clinic, password: ${demoPassword})\n${accounts.map((a) => `  ${a.email}  ${a.role}`).join("\n")}\n  ${demoSuperAdmin.email}  super admin (platform login)\n`);
}

seedDemo().finally(async () => { await prisma.$disconnect(); });
