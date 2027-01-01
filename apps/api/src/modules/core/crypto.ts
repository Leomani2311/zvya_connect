import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encryption of secrets stored in the database (MFA secrets, outbound webhook signing secrets,
 * messaging channel credentials).
 *
 * - One master key, ENCRYPTION_KEY (32 random bytes, base64 or hex), separate from SESSION_SECRET.
 *   In production it is injected from AWS Secrets Manager by ECS; it never lives in the repository.
 * - Each purpose gets its own key, derived with HKDF-SHA256, and the purpose is bound to the
 *   ciphertext as associated data, so a value cannot be copied from one field into another.
 * - Ciphertexts carry the key id: "v2.<keyId>.<iv>.<tag>.<data>". To rotate, make the new key
 *   ENCRYPTION_KEY (new ENCRYPTION_KEY_ID), list the old one in ENCRYPTION_KEYS_PREVIOUS
 *   ("oldId:key,…"), run `pnpm --filter @zyva/api secrets:reencrypt`, then drop the old key.
 * - Values written before this scheme ("<iv>.<tag>.<data>", key derived from SESSION_SECRET) are
 *   still readable while SESSION_SECRET is set; the re-encryption script upgrades them.
 * - Local development without ENCRYPTION_KEY uses a key derived from SESSION_SECRET (key id "dev").
 *   Production refuses to start without ENCRYPTION_KEY (see encryptionConfigProblem()).
 */
// "job-token": one-time links (verification, reset, invitation) inside queued email jobs. They expire
// within 7 days, so secrets:reencrypt skips them: keep a retired key in ENCRYPTION_KEYS_PREVIOUS that long.
// "feedback-token": a feedback link token, kept only until its email is sent (FeedbackRequest.tokenEnc);
// secrets:reencrypt skips it, like job-token.
// "maps-api-key": a business's own Google Maps Platform key, for prospecting (PlacesConnection.keyEnc).
export type SecretPurpose = "mfa-secret" | "webhook-secret" | "channel-credentials" | "job-token" | "maps-api-key" | "feedback-token" | "ai-provider-key";

const VERSION = "v2";
const KEY_ID = /^[a-z0-9-]{1,16}$/;

function decodeKey(raw: string, name: string) {
  const text = raw.trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (key.length !== 32) throw new Error(`${name} must be 32 random bytes, base64 or hex encoded (generate one with: openssl rand -base64 32)`);
  return key;
}

type Keyring = { currentId: string; keys: Map<string, Buffer> };
let cached: { signature: string; ring: Keyring } | undefined;

/** The master keys by id, from the environment. Read on each call (cheap; cached by value) so tests and rotation can change them. */
function keyring(): Keyring {
  const env = process.env;
  const signature = [env.ENCRYPTION_KEY, env.ENCRYPTION_KEY_ID, env.ENCRYPTION_KEYS_PREVIOUS, env.SESSION_SECRET, env.NODE_ENV].join("\u0000");
  if (cached?.signature === signature) return cached.ring;
  const keys = new Map<string, Buffer>();
  let currentId: string;
  if (env.ENCRYPTION_KEY) {
    currentId = env.ENCRYPTION_KEY_ID || "k1";
    if (!KEY_ID.test(currentId)) throw new Error("ENCRYPTION_KEY_ID may contain only a-z, 0-9 and '-' (up to 16 characters)");
    keys.set(currentId, decodeKey(env.ENCRYPTION_KEY, "ENCRYPTION_KEY"));
  } else {
    if (env.NODE_ENV === "production") throw new Error("ENCRYPTION_KEY is required in production");
    currentId = "dev";
    keys.set(currentId, createHash("sha256").update(`zyva-dev-encryption:${sessionSecret()}`).digest());
  }
  for (const entry of (env.ENCRYPTION_KEYS_PREVIOUS ?? "").split(",").map((e) => e.trim()).filter(Boolean)) {
    const at = entry.indexOf(":");
    const id = entry.slice(0, at);
    if (at < 1 || !KEY_ID.test(id)) throw new Error("ENCRYPTION_KEYS_PREVIOUS must look like 'keyId:base64key,keyId:base64key'");
    if (!keys.has(id)) keys.set(id, decodeKey(entry.slice(at + 1), `ENCRYPTION_KEYS_PREVIOUS (${id})`));
  }
  const ring = { currentId, keys };
  cached = { signature, ring };
  return ring;
}

function sessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 16) throw new Error("SESSION_SECRET (16+ characters) is required");
  return secret;
}

const purposeKey = (master: Buffer, purpose: SecretPurpose) =>
  Buffer.from(hkdfSync("sha256", master, Buffer.from("zyva-connect"), Buffer.from(`zyva:${purpose}:v2`), 32));
const aad = (purpose: SecretPurpose, keyId: string) => Buffer.from(`${VERSION}|${purpose}|${keyId}`);

export function encryptSecret(purpose: SecretPurpose, plain: string) {
  const { currentId, keys } = keyring();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", purposeKey(keys.get(currentId)!, purpose), iv);
  cipher.setAAD(aad(purpose, currentId));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, currentId, ...[iv, cipher.getAuthTag(), data].map((part) => part.toString("base64url"))].join(".");
}

export function decryptSecret(purpose: SecretPurpose, sealed: string) {
  const parts = sealed.split(".");
  if (parts.length === 3) return decryptLegacy(parts);
  const [version, keyId, iv, tag, data] = parts;
  if (version !== VERSION || !keyId || !iv || !tag || data === undefined) throw new Error("Malformed encrypted value");
  const master = keyring().keys.get(keyId);
  if (!master) throw new Error(`Encryption key "${keyId}" is not configured (ENCRYPTION_KEY or ENCRYPTION_KEYS_PREVIOUS)`);
  const decipher = createDecipheriv("aes-256-gcm", purposeKey(master, purpose), Buffer.from(iv, "base64url"));
  decipher.setAAD(aad(purpose, keyId));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

/** Values written before key ids existed: one key for everything, derived from SESSION_SECRET. */
function decryptLegacy([iv, tag, data]: string[]) {
  const key = createHash("sha256").update(`zyva-mfa:${sessionSecret()}`).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv!, "base64url"));
  decipher.setAuthTag(Buffer.from(tag!, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data!, "base64url")), decipher.final()]).toString("utf8");
}

/** True when the value is not encrypted with the current key (legacy format or an older key id). */
export function needsReencryption(sealed: string) {
  const parts = sealed.split(".");
  return parts.length !== 5 || parts[0] !== VERSION || parts[1] !== keyring().currentId;
}

/** A configuration problem that must stop the API from starting, or null. */
export function encryptionConfigProblem(): string | null {
  try {
    if (process.env.NODE_ENV === "production" && !process.env.ENCRYPTION_KEY) return "ENCRYPTION_KEY is required in production (32 random bytes from Secrets Manager)";
    keyring();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
