// Password checks: real hashes verify; anything else fails without an error.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hashPassword, verifyPassword } from "../src/modules/core/password.js";

describe("verifyPassword", () => {
  test("a real hash accepts the right password and refuses a wrong one", async () => {
    const hash = await hashPassword("Correct horse 42");
    assert.equal(await verifyPassword(hash, "Correct horse 42"), true);
    assert.equal(await verifyPassword(hash, "wrong"), false);
  });
  test("a stored value that isn't a hash refuses every password instead of throwing", async () => {
    for (const bad of ["not-a-real-hash", "", "$2b$10$bcrypt-looking", "$argon2id$garbage"]) {
      const result = await verifyPassword(bad, "anything").catch((e) => e);
      assert.equal(result, false, bad);
    }
  });
});
