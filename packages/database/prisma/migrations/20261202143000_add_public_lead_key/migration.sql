ALTER TABLE "Organisation"
ADD COLUMN "publicLeadKey" VARCHAR(64) NOT NULL DEFAULT gen_random_uuid()::text;

CREATE UNIQUE INDEX "Organisation_publicLeadKey_key"
ON "Organisation"("publicLeadKey");
