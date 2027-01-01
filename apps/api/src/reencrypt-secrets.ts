// Re-encrypts every stored secret with the current ENCRYPTION_KEY: run after rotating the key, and once
// after upgrading from the SESSION_SECRET-derived scheme. Safe to run again; values already on the
// current key are left alone. Usage: pnpm secrets:reencrypt [--dry-run]
import { prisma, runAsSystem } from "@zyva/database";
import { decryptSecret, encryptSecret, needsReencryption, type SecretPurpose } from "./modules/core/crypto.js";

type Column = { label: string; purpose: SecretPurpose; rows: () => Promise<Array<{ id: string; value: string | null }>>; save: (id: string, from: string, to: string) => Promise<number> };

const columns: Column[] = [
  { label: "User.mfaSecretEnc", purpose: "mfa-secret",
    rows: async () => (await prisma.user.findMany({ where: { mfaSecretEnc: { not: null } }, select: { id: true, mfaSecretEnc: true } })).map((r) => ({ id: r.id, value: r.mfaSecretEnc })),
    save: async (id, from, to) => (await prisma.user.updateMany({ where: { id, mfaSecretEnc: from }, data: { mfaSecretEnc: to } })).count },
  { label: "WebhookEndpoint.secretEnc", purpose: "webhook-secret",
    rows: async () => (await prisma.webhookEndpoint.findMany({ select: { id: true, secretEnc: true } })).map((r) => ({ id: r.id, value: r.secretEnc })),
    save: async (id, from, to) => (await prisma.webhookEndpoint.updateMany({ where: { id, secretEnc: from }, data: { secretEnc: to } })).count },
  { label: "ChannelConfig.credentialsEnc", purpose: "channel-credentials",
    rows: async () => (await prisma.channelConfig.findMany({ where: { credentialsEnc: { not: null } }, select: { id: true, credentialsEnc: true } })).map((r) => ({ id: r.id, value: r.credentialsEnc })),
    save: async (id, from, to) => (await prisma.channelConfig.updateMany({ where: { id, credentialsEnc: from }, data: { credentialsEnc: to } })).count },
  { label: "AiProviderKey.keyEnc", purpose: "ai-provider-key",
    rows: async () => (await prisma.aiProviderKey.findMany({ select: { id: true, keyEnc: true } })).map((r) => ({ id: r.id, value: r.keyEnc })),
    save: async (id, from, to) => (await prisma.aiProviderKey.updateMany({ where: { id, keyEnc: from }, data: { keyEnc: to } })).count },
  { label: "PlacesConnection.keyEnc", purpose: "maps-api-key",
    rows: async () => (await prisma.placesConnection.findMany({ select: { id: true, keyEnc: true } })).map((r) => ({ id: r.id, value: r.keyEnc })),
    save: async (id, from, to) => (await prisma.placesConnection.updateMany({ where: { id, keyEnc: from }, data: { keyEnc: to } })).count },
];

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  let failures = 0;
  await runAsSystem(async () => {
    for (const column of columns) {
      let updated = 0, current = 0;
      for (const row of await column.rows()) {
        if (!row.value) continue;
        if (!needsReencryption(row.value)) { current++; continue; }
        try {
          const sealed = encryptSecret(column.purpose, decryptSecret(column.purpose, row.value));
          // Conditional on the old value, so a secret changed meanwhile by the app is not overwritten.
          if (!dryRun) updated += await column.save(row.id, row.value, sealed); else updated++;
        } catch (e) {
          failures++;
          console.error(`  ${column.label} ${row.id}: cannot decrypt (${(e as Error).message})`);
        }
      }
      console.log(`${column.label}: ${updated} ${dryRun ? "to re-encrypt" : "re-encrypted"}, ${current} already on the current key`);
    }
  });
  await prisma.$disconnect();
  if (failures) { console.error(`${failures} value(s) could not be decrypted. Keep the old key configured until they are fixed.`); process.exitCode = 1; }
}

void main();
