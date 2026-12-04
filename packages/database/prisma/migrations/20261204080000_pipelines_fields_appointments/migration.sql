-- CreateEnum
CREATE TYPE "StageOutcome" AS ENUM ('OPEN', 'WON', 'LOST');

-- CreateEnum
CREATE TYPE "CustomFieldEntity" AS ENUM ('CUSTOMER', 'LEAD');

-- CreateEnum
CREATE TYPE "CustomFieldType" AS ENUM ('TEXT', 'NUMBER', 'DATE', 'SELECT', 'BOOLEAN');

-- CreateEnum
CREATE TYPE "AppointmentStatus" AS ENUM ('SCHEDULED', 'CONFIRMED', 'COMPLETED', 'NO_SHOW', 'CANCELLED');

-- DropIndex
DROP INDEX "LeadStage_organisationId_key_key";

-- DropIndex
DROP INDEX "LeadStage_organisationId_position_key";

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "customFields" JSONB;

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "customFields" JSONB;

-- AlterTable
ALTER TABLE "LeadStage" ADD COLUMN     "outcome" "StageOutcome" NOT NULL DEFAULT 'OPEN',
ADD COLUMN     "pipelineId" UUID;

-- CreateTable
CREATE TABLE "Pipeline" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Pipeline_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadSource" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomFieldDefinition" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "entity" "CustomFieldEntity" NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "type" "CustomFieldType" NOT NULL,
    "options" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "required" BOOLEAN NOT NULL DEFAULT false,
    "position" INTEGER NOT NULL DEFAULT 0,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomFieldDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Appointment" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "branchId" UUID,
    "customerId" UUID NOT NULL,
    "leadId" UUID,
    "assignedUserId" UUID,
    "title" VARCHAR(120) NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" "AppointmentStatus" NOT NULL DEFAULT 'SCHEDULED',
    "reminderMinutesBefore" INTEGER,
    "reminderTaskId" UUID,
    "statusChangedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Appointment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Pipeline_organisationId_position_idx" ON "Pipeline"("organisationId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "Pipeline_organisationId_id_key" ON "Pipeline"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Pipeline_organisationId_name_key" ON "Pipeline"("organisationId", "name");

-- CreateIndex
CREATE INDEX "LeadSource_organisationId_active_position_idx" ON "LeadSource"("organisationId", "active", "position");

-- CreateIndex
CREATE UNIQUE INDEX "LeadSource_organisationId_name_key" ON "LeadSource"("organisationId", "name");

-- CreateIndex
CREATE INDEX "CustomFieldDefinition_organisationId_entity_position_idx" ON "CustomFieldDefinition"("organisationId", "entity", "position");

-- CreateIndex
CREATE UNIQUE INDEX "CustomFieldDefinition_organisationId_entity_key_key" ON "CustomFieldDefinition"("organisationId", "entity", "key");

-- CreateIndex
CREATE INDEX "Appointment_organisationId_startsAt_idx" ON "Appointment"("organisationId", "startsAt");

-- CreateIndex
CREATE INDEX "Appointment_organisationId_assignedUserId_startsAt_idx" ON "Appointment"("organisationId", "assignedUserId", "startsAt");

-- CreateIndex
CREATE INDEX "Appointment_organisationId_customerId_idx" ON "Appointment"("organisationId", "customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_organisationId_id_key" ON "Appointment"("organisationId", "id");

-- CreateIndex
CREATE INDEX "LeadStage_pipelineId_position_idx" ON "LeadStage"("pipelineId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "LeadStage_pipelineId_key_key" ON "LeadStage"("pipelineId", "key");

-- Data: one default pipeline per organisation; existing stages join it.
INSERT INTO "Pipeline" ("id", "organisationId", "name", "position", "isDefault", "updatedAt")
SELECT gen_random_uuid(), o."id", 'Sales pipeline', 0, true, CURRENT_TIMESTAMP FROM "Organisation" o;
UPDATE "LeadStage" s SET "pipelineId" = p."id" FROM "Pipeline" p WHERE p."organisationId" = s."organisationId" AND p."isDefault";
ALTER TABLE "LeadStage" ALTER COLUMN "pipelineId" SET NOT NULL;

-- Data: closing stages get an explicit outcome (previously inferred from the key).
UPDATE "LeadStage" SET "outcome" = 'LOST' WHERE "isTerminal" AND "key" LIKE '%lost%';
UPDATE "LeadStage" SET "outcome" = 'WON' WHERE "isTerminal" AND "key" NOT LIKE '%lost%';

-- Data: default lead sources for every organisation.
INSERT INTO "LeadSource" ("id", "organisationId", "name", "position")
SELECT gen_random_uuid(), o."id", src.name, src.pos FROM "Organisation" o
CROSS JOIN (VALUES ('Walk-in',0),('Phone call',1),('WhatsApp',2),('Website',3),('Instagram',4),('Facebook',5),('Google Ads',6),('Referral',7),('Manual entry',8),('CSV import',9)) AS src(name, pos);

-- AddForeignKey
ALTER TABLE "Pipeline" ADD CONSTRAINT "Pipeline_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadStage" ADD CONSTRAINT "LeadStage_organisationId_pipelineId_fkey" FOREIGN KEY ("organisationId", "pipelineId") REFERENCES "Pipeline"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadSource" ADD CONSTRAINT "LeadSource_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomFieldDefinition" ADD CONSTRAINT "CustomFieldDefinition_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_organisationId_branchId_fkey" FOREIGN KEY ("organisationId", "branchId") REFERENCES "Branch"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_organisationId_customerId_fkey" FOREIGN KEY ("organisationId", "customerId") REFERENCES "Customer"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_organisationId_leadId_fkey" FOREIGN KEY ("organisationId", "leadId") REFERENCES "Lead"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_assignedUserId_fkey" FOREIGN KEY ("assignedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

