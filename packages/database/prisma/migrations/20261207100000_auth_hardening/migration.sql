-- Account lockout after repeated failed sign-ins, and device details for the list of signed-in sessions.
ALTER TABLE "User" ADD COLUMN "failedAuthCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "authLockedUntil" TIMESTAMP(3);
ALTER TABLE "Session" ADD COLUMN "userAgent" VARCHAR(300);
ALTER TABLE "Session" ADD COLUMN "lastSeenAt" TIMESTAMP(3);
