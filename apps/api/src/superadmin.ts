// Super admin bootstrap, run on the server (or in an ECS task) with the API's environment:
//
//   pnpm superadmin list
//   pnpm superadmin grant <email>
//
// No API route can create a super admin out of nothing: the first one is made here, by someone who
// can already run commands next to the database. After that, super admins manage admins in the
// admin console. The account must already exist and be verified, and its email must be on
// SUPER_ADMIN_EMAIL_DOMAIN. It must also turn on two-step verification, which the admin console
// asks for at the first sign-in.
import { hostname } from "node:os";
import { closeDatabase, prisma, runAsSystem } from "@zyva/database";
import { adminEmailDomain, isAdminEmail } from "./modules/platform/platform-access.js";
import { recordPlatformAudit } from "./modules/platform/platform-audit.js";

async function list() {
  const admins = await runAsSystem(() => prisma.platformAdmin.findMany({ orderBy: { createdAt: "asc" }, include: { user: { select: { email: true, mfaEnabledAt: true } }, role: { select: { name: true } } } }));
  if (!admins.length) { console.log("No platform admins yet."); return; }
  for (const a of admins) {
    console.log(`${a.user.email}\t${a.superAdmin ? "super admin" : a.role?.name ?? "no role"}\t${a.status}\t2FA ${a.user.mfaEnabledAt ? "on" : "off"}`);
  }
}

async function grant(emailInput: string | undefined) {
  const domain = adminEmailDomain();
  if (!domain) throw new Error("Set SUPER_ADMIN_EMAIL_DOMAIN (for example zyvacare.com) first.");
  const email = (emailInput ?? "").trim().toLowerCase();
  if (!isAdminEmail(email)) throw new Error(`Give an email address on @${domain}.`);
  await runAsSystem(async () => {
    const user = await prisma.user.findUnique({ where: { emailNormalized: email } });
    if (!user) throw new Error("No account uses this email. Sign up (or accept an invitation) with it first.");
    if (!user.emailVerifiedAt) throw new Error("Verify this account's email first.");
    if (user.disabledAt || user.deletedAt) throw new Error("This account is suspended or deleted.");
    await prisma.$transaction(async (tx) => {
      const admin = await tx.platformAdmin.upsert({
        where: { userId: user.id },
        create: { userId: user.id, superAdmin: true, status: "ACTIVE" },
        update: { superAdmin: true, status: "ACTIVE", roleId: null },
      });
      await recordPlatformAudit({ userId: null }, { action: "platform.super_admin_granted_cli", targetType: "PlatformAdmin", targetId: admin.id, metadata: { userId: user.id, host: hostname() } }, tx);
    });
    console.log(`${email} is now a super admin.${user.mfaEnabledAt ? "" : " Two-step verification will be set up at the first admin console sign-in."}`);
  });
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === "list") await list();
  else if (command === "grant") await grant(argument);
  else { console.log("Usage: pnpm superadmin list | pnpm superadmin grant <email>"); process.exitCode = 1; }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
