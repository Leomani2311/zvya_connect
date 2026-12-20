# Encryption keys and sign-in protection

## ENCRYPTION_KEY

Secrets stored in the database are encrypted with AES-256-GCM (`apps/api/src/modules/core/crypto.ts`):
MFA secrets (`User.mfaSecretEnc`), outbound webhook signing secrets (`WebhookEndpoint.secretEnc`) and
messaging channel credentials (`ChannelConfig.credentialsEnc`).

- `ENCRYPTION_KEY`: 32 random bytes, base64 or hex (`openssl rand -base64 32`). It is separate from
  `SESSION_SECRET`. In production ECS injects it from AWS Secrets Manager. It is never in the
  repository, Terraform state or logs. **The API refuses to start in production without it.**
- `ENCRYPTION_KEY_ID`: a short id for that key (default `k1`), written into every value it encrypts
  (`v2.<keyId>.<iv>.<tag>.<data>`).
- Each kind of secret has its own key, derived with HKDF, and its purpose is bound to the ciphertext.
  An encrypted value copied into a different column will not decrypt.
- Locally, without `ENCRYPTION_KEY`, a key derived from `SESSION_SECRET` is used (key id `dev`).
- Values written before this scheme (derived from `SESSION_SECRET`, no key id) are still read while
  `SESSION_SECRET` is unchanged. The re-encryption script upgrades them.

### Rotating the key

1. Create the new key in Secrets Manager.
2. Deploy with `ENCRYPTION_KEY` = new key, `ENCRYPTION_KEY_ID` = a new id (for example `k2`), and
   `ENCRYPTION_KEYS_PREVIOUS` = `k1:<old key>`. New values use `k2`; old ones still decrypt.
3. Run `pnpm secrets:reencrypt` (first with `-- --dry-run`). It re-encrypts every value not on the
   current key. Each update only applies if the value has not changed meanwhile. It exits non-zero if a
   value cannot be decrypted.
4. Once it reports nothing left to re-encrypt, remove `ENCRYPTION_KEYS_PREVIOUS` and retire the old key.

After upgrading an existing installation, run step 3 once to move values off `SESSION_SECRET`.
Rotating `SESSION_SECRET` before that would make those values unreadable.

## Sign-in protection

- **Lockout:** after 5 consecutive failed attempts (a wrong password, or a wrong second-factor code),
  sign-in is refused for 1 minute. Each further failure doubles the lock (2, 4, … up to 30 minutes),
  even with the right password. A successful sign-in, a password reset or a password change resets
  the count. Wrong current passwords on the Security page count too. Per-IP rate limits on the auth
  endpoints still apply. The lock message shows that an account exists, but registration already
  shows that.
- **Two-step sign-in:** each challenge allows 5 codes in total, counted atomically, and gives exactly
  one session. Turning MFA on ends every other session. Turning it off needs the password and a code.
  A setup restarted in another tab cannot be switched on with a code for the old secret.
- **Sessions:** the Security page lists signed-in devices (browser, sign-in time, last active, updated
  at most every 5 minutes). Users can sign out of one device or all others. Changing the password signs
  out every other session.
- **Invitations:** an account whose email address was never verified may have been registered by
  someone else. Accepting an invitation for it asks for a new password and removes that account's
  sessions, MFA and pending tokens.
