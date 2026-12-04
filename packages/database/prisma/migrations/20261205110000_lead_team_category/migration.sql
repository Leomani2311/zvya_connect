-- Leads can belong to a team (category).
-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "teamCategoryId" UUID;

-- CreateIndex
CREATE INDEX "Lead_organisationId_teamCategoryId_status_idx" ON "Lead"("organisationId", "teamCategoryId", "status");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_organisationId_teamCategoryId_fkey" FOREIGN KEY ("organisationId", "teamCategoryId") REFERENCES "TeamCategory"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
