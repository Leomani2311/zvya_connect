-- Company knowledge files: metadata and extracted text; the bytes live in object storage. Additive only.
-- CreateEnum
CREATE TYPE "KnowledgeFileKind" AS ENUM ('PITCH_DECK', 'DOCUMENT');

-- CreateEnum
CREATE TYPE "KnowledgeFileText" AS ENUM ('EXTRACTED', 'NO_TEXT', 'FAILED');

-- CreateTable
CREATE TABLE "KnowledgeFile" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "kind" "KnowledgeFileKind" NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "contentType" VARCHAR(120) NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "storageKey" VARCHAR(300) NOT NULL,
    "textStatus" "KnowledgeFileText" NOT NULL,
    "text" TEXT,
    "textChars" INTEGER NOT NULL DEFAULT 0,
    "aiUse" BOOLEAN NOT NULL DEFAULT false,
    "uploadedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeFile_storageKey_key" ON "KnowledgeFile"("storageKey");

-- CreateIndex
CREATE INDEX "KnowledgeFile_organisationId_createdAt_idx" ON "KnowledgeFile"("organisationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeFile_organisationId_sha256_key" ON "KnowledgeFile"("organisationId", "sha256");

-- AddForeignKey
ALTER TABLE "KnowledgeFile" ADD CONSTRAINT "KnowledgeFile_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- At most one pitch deck per organisation.
CREATE UNIQUE INDEX "KnowledgeFile_one_pitch_deck" ON "KnowledgeFile"("organisationId") WHERE "kind" = 'PITCH_DECK';

-- Tenant isolation, as for every organisation-owned table.
ALTER TABLE "KnowledgeFile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgeFile" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "KnowledgeFile" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
