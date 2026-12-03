import { createHash, randomBytes } from "node:crypto";

/** Opaque tokens are stored only as SHA-256 hashes. */
export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function newToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}
