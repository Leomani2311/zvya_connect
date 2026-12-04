-- Team management: custom roles, team categories, shifts, member branch and invitations.
-- AlterEnum
ALTER TYPE "MembershipRole" ADD VALUE 'CUSTOM';

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "branchId" UUID,
ADD COLUMN     "customRoleId" UUID,
ADD COLUMN     "inviteCreatedUser" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "inviteExpiresAt" TIMESTAMP(3),
ADD COLUMN     "inviteTokenHash" VARCHAR(128),
ADD COLUMN     "invitedById" UUID,
ADD COLUMN     "teamCategoryId" UUID;

-- CreateTable
CREATE TABLE "Role" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(240),
    "permissions" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Role_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamCategory" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(240),
    "color" VARCHAR(16) NOT NULL DEFAULT 'blue',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Shift" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "branchId" UUID,
    "name" VARCHAR(80) NOT NULL,
    "startTime" VARCHAR(5) NOT NULL,
    "endTime" VARCHAR(5) NOT NULL,
    "days" INTEGER[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Shift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftAssignment" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "shiftId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShiftAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Role_organisationId_id_key" ON "Role"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Role_organisationId_name_key" ON "Role"("organisationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "TeamCategory_organisationId_id_key" ON "TeamCategory"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "TeamCategory_organisationId_name_key" ON "TeamCategory"("organisationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Shift_organisationId_id_key" ON "Shift"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Shift_organisationId_name_key" ON "Shift"("organisationId", "name");

-- CreateIndex
CREATE INDEX "ShiftAssignment_organisationId_membershipId_idx" ON "ShiftAssignment"("organisationId", "membershipId");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftAssignment_shiftId_membershipId_key" ON "ShiftAssignment"("shiftId", "membershipId");

-- CreateIndex
CREATE UNIQUE INDEX "Membership_inviteTokenHash_key" ON "Membership"("inviteTokenHash");

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_organisationId_customRoleId_fkey" FOREIGN KEY ("organisationId", "customRoleId") REFERENCES "Role"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_organisationId_teamCategoryId_fkey" FOREIGN KEY ("organisationId", "teamCategoryId") REFERENCES "TeamCategory"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_organisationId_branchId_fkey" FOREIGN KEY ("organisationId", "branchId") REFERENCES "Branch"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Role" ADD CONSTRAINT "Role_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamCategory" ADD CONSTRAINT "TeamCategory_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_organisationId_branchId_fkey" FOREIGN KEY ("organisationId", "branchId") REFERENCES "Branch"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_organisationId_shiftId_fkey" FOREIGN KEY ("organisationId", "shiftId") REFERENCES "Shift"("organisationId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_organisationId_membershipId_fkey" FOREIGN KEY ("organisationId", "membershipId") REFERENCES "Membership"("organisationId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security: the new tenant tables follow the same tenant_isolation policy as the others.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Role', 'TeamCategory', 'Shift', 'ShiftAssignment'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation())',
      t
    );
  END LOOP;
END $$;