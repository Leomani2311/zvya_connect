-- Business templates and template-first onboarding: global catalogue (industries, categories,
-- sizes, modules, templates and their versions), per-organisation profile, modules and workflows,
-- and per-user onboarding sessions. Additive: existing organisations get no profile and keep
-- every feature they have. Rollback: packages/database/sql/rollback/20261231073024_business_templates.sql

-- CreateEnum
CREATE TYPE "BusinessSize" AS ENUM ('MICRO', 'SMALL', 'MEDIUM', 'LARGE', 'ENTERPRISE');

-- CreateEnum
CREATE TYPE "ModuleAvailability" AS ENUM ('AVAILABLE', 'COMING_SOON', 'RETIRED');

-- CreateEnum
CREATE TYPE "TemplateVersionStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');

-- CreateEnum
CREATE TYPE "OrganisationModuleStatus" AS ENUM ('ENABLED', 'DISABLED', 'REQUESTED');

-- CreateEnum
CREATE TYPE "OrganisationWorkflowKind" AS ENUM ('AUTOMATION', 'AI_AGENT');

-- CreateEnum
CREATE TYPE "OrganisationWorkflowStatus" AS ENUM ('PENDING_APPROVAL', 'ACTIVE', 'DISMISSED', 'UNAVAILABLE');

-- CreateEnum
CREATE TYPE "OnboardingStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'ABANDONED');

-- CreateTable
CREATE TABLE "Industry" (
    "id" UUID NOT NULL,
    "key" VARCHAR(60) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(400),
    "icon" VARCHAR(40),
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Industry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessCategory" (
    "id" UUID NOT NULL,
    "industryId" UUID NOT NULL,
    "key" VARCHAR(60) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(400),
    "icon" VARCHAR(40),
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "templateId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessSizeProfile" (
    "size" "BusinessSize" NOT NULL,
    "label" VARCHAR(60) NOT NULL,
    "minEmployees" INTEGER NOT NULL,
    "maxEmployees" INTEGER,
    "description" VARCHAR(300),
    "recommendations" JSONB NOT NULL DEFAULT '{}',
    "position" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessSizeProfile_pkey" PRIMARY KEY ("size")
);

-- CreateTable
CREATE TABLE "PlatformModule" (
    "key" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(400) NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "icon" VARCHAR(40),
    "core" BOOLEAN NOT NULL DEFAULT false,
    "dependencies" TEXT[],
    "availability" "ModuleAvailability" NOT NULL DEFAULT 'AVAILABLE',
    "featureKeys" TEXT[],
    "planCodes" TEXT[],
    "defaultConfig" JSONB NOT NULL DEFAULT '{}',
    "permissions" TEXT[],
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformModule_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "BusinessTemplate" (
    "id" UUID NOT NULL,
    "key" VARCHAR(60) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(400),
    "industryId" UUID,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessTemplateVersion" (
    "id" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "TemplateVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "definition" JSONB NOT NULL,
    "notes" VARCHAR(500),
    "createdById" UUID,
    "publishedById" UUID,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BusinessTemplateVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganisationProfile" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "templateVersionId" UUID NOT NULL,
    "industryKey" VARCHAR(60) NOT NULL,
    "categoryKey" VARCHAR(60) NOT NULL,
    "businessSize" "BusinessSize" NOT NULL,
    "sizeOverridden" BOOLEAN NOT NULL DEFAULT false,
    "employeeCount" INTEGER NOT NULL,
    "locationCount" INTEGER NOT NULL,
    "businessPhone" VARCHAR(32),
    "country" VARCHAR(2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "addressLine" VARCHAR(300),
    "city" VARCHAR(120),
    "region" VARCHAR(120),
    "postalCode" VARCHAR(20),
    "configuration" JSONB NOT NULL,
    "onboardingSessionId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganisationModule" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "moduleKey" VARCHAR(40) NOT NULL,
    "status" "OrganisationModuleStatus" NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "changedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationModule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganisationWorkflow" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "kind" "OrganisationWorkflowKind" NOT NULL,
    "presetKey" VARCHAR(60) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(400),
    "moduleKey" VARCHAR(40) NOT NULL,
    "status" "OrganisationWorkflowStatus" NOT NULL,
    "definition" JSONB NOT NULL,
    "automationRuleId" UUID,
    "approvedById" UUID,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationWorkflow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnboardingSession" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "status" "OnboardingStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "step" VARCHAR(40) NOT NULL DEFAULT 'industry',
    "data" JSONB NOT NULL DEFAULT '{}',
    "resultOrganisationId" UUID,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OnboardingSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Industry_key_key" ON "Industry"("key");

-- CreateIndex
CREATE INDEX "Industry_active_position_idx" ON "Industry"("active", "position");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessCategory_key_key" ON "BusinessCategory"("key");

-- CreateIndex
CREATE INDEX "BusinessCategory_industryId_active_position_idx" ON "BusinessCategory"("industryId", "active", "position");

-- CreateIndex
CREATE INDEX "PlatformModule_availability_position_idx" ON "PlatformModule"("availability", "position");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessTemplate_key_key" ON "BusinessTemplate"("key");

-- CreateIndex
CREATE INDEX "BusinessTemplateVersion_templateId_status_idx" ON "BusinessTemplateVersion"("templateId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessTemplateVersion_templateId_version_key" ON "BusinessTemplateVersion"("templateId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationProfile_organisationId_key" ON "OrganisationProfile"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationProfile_onboardingSessionId_key" ON "OrganisationProfile"("onboardingSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationProfile_organisationId_id_key" ON "OrganisationProfile"("organisationId", "id");

-- CreateIndex
CREATE INDEX "OrganisationModule_organisationId_status_idx" ON "OrganisationModule"("organisationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationModule_organisationId_moduleKey_key" ON "OrganisationModule"("organisationId", "moduleKey");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationModule_organisationId_id_key" ON "OrganisationModule"("organisationId", "id");

-- CreateIndex
CREATE INDEX "OrganisationWorkflow_organisationId_status_idx" ON "OrganisationWorkflow"("organisationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationWorkflow_organisationId_kind_presetKey_key" ON "OrganisationWorkflow"("organisationId", "kind", "presetKey");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationWorkflow_organisationId_automationRuleId_key" ON "OrganisationWorkflow"("organisationId", "automationRuleId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationWorkflow_organisationId_id_key" ON "OrganisationWorkflow"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "OnboardingSession_resultOrganisationId_key" ON "OnboardingSession"("resultOrganisationId");

-- CreateIndex
CREATE INDEX "OnboardingSession_userId_status_idx" ON "OnboardingSession"("userId", "status");

-- AddForeignKey
ALTER TABLE "BusinessCategory" ADD CONSTRAINT "BusinessCategory_industryId_fkey" FOREIGN KEY ("industryId") REFERENCES "Industry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusinessCategory" ADD CONSTRAINT "BusinessCategory_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "BusinessTemplate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusinessTemplate" ADD CONSTRAINT "BusinessTemplate_industryId_fkey" FOREIGN KEY ("industryId") REFERENCES "Industry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusinessTemplateVersion" ADD CONSTRAINT "BusinessTemplateVersion_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "BusinessTemplate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationProfile" ADD CONSTRAINT "OrganisationProfile_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationProfile" ADD CONSTRAINT "OrganisationProfile_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "BusinessTemplate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationProfile" ADD CONSTRAINT "OrganisationProfile_templateVersionId_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "BusinessTemplateVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationModule" ADD CONSTRAINT "OrganisationModule_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationModule" ADD CONSTRAINT "OrganisationModule_moduleKey_fkey" FOREIGN KEY ("moduleKey") REFERENCES "PlatformModule"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationWorkflow" ADD CONSTRAINT "OrganisationWorkflow_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationWorkflow" ADD CONSTRAINT "OrganisationWorkflow_organisationId_automationRuleId_fkey" FOREIGN KEY ("organisationId", "automationRuleId") REFERENCES "AutomationRule"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnboardingSession" ADD CONSTRAINT "OnboardingSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Rules the schema cannot express ----------
-- One onboarding in progress per user; one published version per template; one default template.
CREATE UNIQUE INDEX "OnboardingSession_one_in_progress" ON "OnboardingSession"("userId") WHERE "status" = 'IN_PROGRESS';
CREATE UNIQUE INDEX "BusinessTemplateVersion_one_published" ON "BusinessTemplateVersion"("templateId") WHERE "status" = 'PUBLISHED';
CREATE UNIQUE INDEX "BusinessTemplate_one_default" ON "BusinessTemplate"(("isDefault")) WHERE "isDefault";

-- Published and retired versions are frozen: organisations point at them and their snapshots name
-- them. Only the status may move on (PUBLISHED -> RETIRED). Drafts can be edited and deleted.
CREATE OR REPLACE FUNCTION zyva_template_version_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'template version % of template % is % and cannot be deleted', OLD."version", OLD."templateId", OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."definition" IS DISTINCT FROM OLD."definition" OR NEW."version" <> OLD."version" OR NEW."templateId" <> OLD."templateId"
       OR (OLD."status" = 'RETIRED' AND NEW."status" <> 'RETIRED') OR NEW."status" = 'DRAFT' THEN
      RAISE EXCEPTION 'template version % of template % is % and cannot be changed: create a new version', OLD."version", OLD."templateId", OLD."status" USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER zyva_template_version_frozen BEFORE UPDATE OR DELETE ON "BusinessTemplateVersion" FOR EACH ROW EXECUTE FUNCTION zyva_template_version_frozen();

-- ---------- Row-level security ----------
-- Catalogue: anyone may read (onboarding, the guards); only the system context (admin console) writes.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT USING (true)', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['OrganisationProfile', 'OrganisationModule', 'OrganisationWorkflow'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation())', t);
  END LOOP;
END $$;

-- Onboarding sessions belong to the signed-in user.
ALTER TABLE "OnboardingSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OnboardingSession" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_owned ON "OnboardingSession"
  USING (zyva_rls_bypass() OR "userId" = zyva_current_user())
  WITH CHECK (zyva_rls_bypass() OR "userId" = zyva_current_user());

-- The startup self-check now also covers the catalogue and onboarding tables.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;

-- ---------- Initial catalogue (packages/database/catalog/initial-catalog.json) ----------
-- The catalogue tables only accept writes in the system context (policies above), so this data
-- migration runs in it: the bypass setting without role separation, the zyva_system role with it.
SET LOCAL app.rls_bypass = 'on';
DO $$ BEGIN
  IF to_regrole('zyva_system') IS NOT NULL AND pg_has_role(current_user, 'zyva_system', 'MEMBER') THEN SET LOCAL ROLE zyva_system; END IF;
END $$;
-- Business sizes
INSERT INTO "BusinessSizeProfile" ("size", "label", "minEmployees", "maxEmployees", "description", "recommendations", "position", "updatedAt") VALUES ('MICRO', 'Micro', 1, 10, '1–10 people, usually one location', '{"automationLevel":"basic","aiAgentCapacity":1,"dashboard":"essentials","integrations":["whatsapp","website_form"]}'::jsonb, 0, now());
INSERT INTO "BusinessSizeProfile" ("size", "label", "minEmployees", "maxEmployees", "description", "recommendations", "position", "updatedAt") VALUES ('SMALL', 'Small', 11, 50, '11–50 people', '{"automationLevel":"standard","aiAgentCapacity":2,"dashboard":"team","integrations":["whatsapp","website_form","email_ses","sms_msg91"]}'::jsonb, 1, now());
INSERT INTO "BusinessSizeProfile" ("size", "label", "minEmployees", "maxEmployees", "description", "recommendations", "position", "updatedAt") VALUES ('MEDIUM', 'Medium', 51, 250, '51–250 people, often several locations', '{"automationLevel":"advanced","aiAgentCapacity":5,"dashboard":"operations","integrations":["whatsapp","website_form","email_ses","sms_msg91","open_api","webhooks"]}'::jsonb, 2, now());
INSERT INTO "BusinessSizeProfile" ("size", "label", "minEmployees", "maxEmployees", "description", "recommendations", "position", "updatedAt") VALUES ('LARGE', 'Large', 251, 1000, '251–1,000 people', '{"automationLevel":"advanced","aiAgentCapacity":10,"dashboard":"operations","integrations":["whatsapp","website_form","email_ses","sms_msg91","open_api","webhooks"]}'::jsonb, 3, now());
INSERT INTO "BusinessSizeProfile" ("size", "label", "minEmployees", "maxEmployees", "description", "recommendations", "position", "updatedAt") VALUES ('ENTERPRISE', 'Enterprise', 1001, NULL, 'More than 1,000 people', '{"automationLevel":"advanced","aiAgentCapacity":25,"dashboard":"operations","integrations":["whatsapp","website_form","email_ses","sms_msg91","open_api","webhooks"]}'::jsonb, 4, now());

-- Module catalogue
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('crm', 'Customer Management', 'Customer records with tags, custom fields, consent history, duplicate merging and CSV import and export.', 'Core', 'ContactRound', true, ARRAY[]::text[], 'AVAILABLE', ARRAY[]::text[], ARRAY[]::text[], ARRAY['records.write', 'customers.import', 'customers.export', 'customers.merge', 'customers.delete']::text[], 0, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('leads', 'Lead Management', 'Enquiries from every source, quick capture and the website enquiry form.', 'Core', 'Target', true, ARRAY['crm']::text[], 'AVAILABLE', ARRAY[]::text[], ARRAY[]::text[], ARRAY['records.write']::text[], 1, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('pipeline', 'Sales Pipeline', 'Configurable pipelines and stages, a board view and conversion tracking.', 'Core', 'Kanban', true, ARRAY['leads']::text[], 'AVAILABLE', ARRAY[]::text[], ARRAY[]::text[], ARRAY['records.write', 'settings.manage']::text[], 2, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('followups', 'Follow-up Automation', 'Follow-up tasks with due dates, owners and overdue tracking for every enquiry.', 'Core', 'CheckSquare', true, ARRAY['crm']::text[], 'AVAILABLE', ARRAY[]::text[], ARRAY[]::text[], ARRAY['records.write']::text[], 3, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('tasks', 'Task Management', 'A shared action list for the team, by due date and assignee.', 'Core', 'ListChecks', true, ARRAY[]::text[], 'AVAILABLE', ARRAY[]::text[], ARRAY[]::text[], ARRAY['records.write']::text[], 4, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('team', 'Team Management', 'Invitations, roles and permissions, team categories, branches and shifts.', 'Core', 'UsersRound', true, ARRAY[]::text[], 'AVAILABLE', ARRAY[]::text[], ARRAY[]::text[], ARRAY['team.manage']::text[], 5, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('communication', 'Customer Communication', 'One-to-one email, SMS and WhatsApp messages with approved templates, checked against consent.', 'Engagement', 'MessageSquare', false, ARRAY['crm']::text[], 'AVAILABLE', ARRAY['messaging']::text[], ARRAY[]::text[], ARRAY['records.write', 'integrations.manage']::text[], 6, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('appointments', 'Appointment Management', 'Bookings against staff shifts, availability, show-up and no-show tracking.', 'Operations', 'CalendarClock', false, ARRAY['crm']::text[], 'AVAILABLE', ARRAY['appointments']::text[], ARRAY[]::text[], ARRAY['records.write']::text[], 7, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('marketing', 'Marketing Automation', 'Campaigns to a filtered audience that only reach people with current consent, with STOP opt-out.', 'Engagement', 'Megaphone', false, ARRAY['communication']::text[], 'AVAILABLE', ARRAY['campaigns']::text[], ARRAY[]::text[], ARRAY['campaigns.manage']::text[], 8, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('reports', 'Reporting and Analytics', 'Funnel, sources and spend, team response times, appointments and AI summaries built from totals only.', 'Insights', 'ChartNoAxesCombined', false, ARRAY['leads']::text[], 'AVAILABLE', ARRAY['reports', 'aiInsights']::text[], ARRAY[]::text[], ARRAY['reports.insights', 'reports.spend']::text[], 9, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('workflows', 'Workflow Automation', 'Rules that assign, prioritise and create follow-ups when a lead arrives or moves stage.', 'Automation', 'Zap', false, ARRAY['leads']::text[], 'AVAILABLE', ARRAY['automation']::text[], ARRAY[]::text[], ARRAY['settings.manage']::text[], 10, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('integrations', 'Integration Management', 'API keys with scopes and signed outbound webhooks for other systems.', 'Platform', 'Plug', false, ARRAY[]::text[], 'AVAILABLE', ARRAY['openApi']::text[], ARRAY[]::text[], ARRAY['integrations.manage']::text[], 11, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('payments', 'Payment Management', 'Payment links, receipts and payment status on customer records.', 'Operations', 'IndianRupee', false, ARRAY['crm']::text[], 'COMING_SOON', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[], 12, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('support', 'Customer Support', 'A shared inbox for customer questions and complaints, with ownership and response times.', 'Engagement', 'LifeBuoy', false, ARRAY['crm', 'communication']::text[], 'COMING_SOON', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[], 13, now());
INSERT INTO "PlatformModule" ("key", "name", "description", "category", "icon", "core", "dependencies", "availability", "featureKeys", "planCodes", "permissions", "position", "updatedAt") VALUES ('ai_agents', 'AI Agents', 'Assistants that draft replies and suggest next steps for staff to approve. They never act on their own and never give clinical advice.', 'Automation', 'Bot', false, ARRAY['workflows', 'reports']::text[], 'COMING_SOON', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[], 14, now());

-- Industries and categories
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'healthcare', 'Healthcare', 'Clinics, hospitals, diagnostics, pharmacies and care at home', 'HeartPulse', 0, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_clinic', 'Clinic', 0, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_hospital', 'Hospital', 1, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_dental_clinic', 'Dental Clinic', 2, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_diagnostic_centre', 'Diagnostic Centre', 3, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_pharmacy', 'Pharmacy', 4, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_home_healthcare', 'Home Healthcare', 5, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'healthcare_telemedicine', 'Telemedicine', 6, now() FROM "Industry" WHERE "key" = 'healthcare';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'education', 'Education', 'Schools, colleges, coaching and training', 'GraduationCap', 1, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'education_school', 'School', 0, now() FROM "Industry" WHERE "key" = 'education';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'education_college', 'College', 1, now() FROM "Industry" WHERE "key" = 'education';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'education_university', 'University', 2, now() FROM "Industry" WHERE "key" = 'education';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'education_coaching_centre', 'Coaching Centre', 3, now() FROM "Industry" WHERE "key" = 'education';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'education_training_institute', 'Training Institute', 4, now() FROM "Industry" WHERE "key" = 'education';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'education_online_education', 'Online Education', 5, now() FROM "Industry" WHERE "key" = 'education';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'retail', 'Retail and Commerce', 'Shops, online stores, wholesale and franchises', 'ShoppingBag', 2, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'retail_retail_shop', 'Retail Shop', 0, now() FROM "Industry" WHERE "key" = 'retail';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'retail_supermarket', 'Supermarket', 1, now() FROM "Industry" WHERE "key" = 'retail';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'retail_ecommerce', 'E-commerce', 2, now() FROM "Industry" WHERE "key" = 'retail';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'retail_wholesale', 'Wholesale', 3, now() FROM "Industry" WHERE "key" = 'retail';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'retail_distributor', 'Distributor', 4, now() FROM "Industry" WHERE "key" = 'retail';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'retail_franchise', 'Franchise', 5, now() FROM "Industry" WHERE "key" = 'retail';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'real_estate', 'Real Estate', 'Agencies, developers, property management and construction', 'Building2', 3, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'real_estate_real_estate_agency', 'Real Estate Agency', 0, now() FROM "Industry" WHERE "key" = 'real_estate';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'real_estate_property_developer', 'Property Developer', 1, now() FROM "Industry" WHERE "key" = 'real_estate';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'real_estate_property_management', 'Property Management', 2, now() FROM "Industry" WHERE "key" = 'real_estate';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'real_estate_construction_company', 'Construction Company', 3, now() FROM "Industry" WHERE "key" = 'real_estate';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'professional_services', 'Professional Services', 'Consulting, agencies, accounting, legal and recruitment', 'Briefcase', 4, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'professional_services_consulting_firm', 'Consulting Firm', 0, now() FROM "Industry" WHERE "key" = 'professional_services';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'professional_services_digital_marketing_agency', 'Digital Marketing Agency', 1, now() FROM "Industry" WHERE "key" = 'professional_services';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'professional_services_accounting_firm', 'Accounting Firm', 2, now() FROM "Industry" WHERE "key" = 'professional_services';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'professional_services_legal_services', 'Legal Services', 3, now() FROM "Industry" WHERE "key" = 'professional_services';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'professional_services_recruitment_agency', 'Recruitment Agency', 4, now() FROM "Industry" WHERE "key" = 'professional_services';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'manufacturing', 'Manufacturing', 'Factories, processing and industrial supply', 'Factory', 5, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'manufacturing_factory', 'Factory', 0, now() FROM "Industry" WHERE "key" = 'manufacturing';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'manufacturing_textile', 'Textile', 1, now() FROM "Industry" WHERE "key" = 'manufacturing';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'manufacturing_food_processing', 'Food Processing', 2, now() FROM "Industry" WHERE "key" = 'manufacturing';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'manufacturing_electronics', 'Electronics', 3, now() FROM "Industry" WHERE "key" = 'manufacturing';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'manufacturing_industrial_supplier', 'Industrial Supplier', 4, now() FROM "Industry" WHERE "key" = 'manufacturing';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'food_hospitality', 'Food and Hospitality', 'Restaurants, hotels, cafes and catering', 'UtensilsCrossed', 6, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'food_hospitality_restaurant', 'Restaurant', 0, now() FROM "Industry" WHERE "key" = 'food_hospitality';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'food_hospitality_hotel', 'Hotel', 1, now() FROM "Industry" WHERE "key" = 'food_hospitality';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'food_hospitality_cafe', 'Cafe', 2, now() FROM "Industry" WHERE "key" = 'food_hospitality';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'food_hospitality_catering', 'Catering', 3, now() FROM "Industry" WHERE "key" = 'food_hospitality';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'food_hospitality_cloud_kitchen', 'Cloud Kitchen', 4, now() FROM "Industry" WHERE "key" = 'food_hospitality';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'logistics', 'Logistics', 'Transport, delivery, courier and warehousing', 'Truck', 7, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'logistics_transport_company', 'Transport Company', 0, now() FROM "Industry" WHERE "key" = 'logistics';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'logistics_delivery_service', 'Delivery Service', 1, now() FROM "Industry" WHERE "key" = 'logistics';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'logistics_courier', 'Courier', 2, now() FROM "Industry" WHERE "key" = 'logistics';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'logistics_warehouse', 'Warehouse', 3, now() FROM "Industry" WHERE "key" = 'logistics';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'technology', 'Technology', 'SaaS, IT services, software and startups', 'Cpu', 8, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'technology_saas_company', 'SaaS Company', 0, now() FROM "Industry" WHERE "key" = 'technology';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'technology_it_services', 'IT Services', 1, now() FROM "Industry" WHERE "key" = 'technology';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'technology_software_development', 'Software Development', 2, now() FROM "Industry" WHERE "key" = 'technology';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'technology_technology_startup', 'Technology Startup', 3, now() FROM "Industry" WHERE "key" = 'technology';
INSERT INTO "Industry" ("id", "key", "name", "description", "icon", "position", "updatedAt") VALUES (gen_random_uuid(), 'other', 'Other Industries', 'Agriculture, automotive, nonprofits, beauty and more', 'Shapes', 9, now());
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'other_agriculture', 'Agriculture', 0, now() FROM "Industry" WHERE "key" = 'other';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'other_automotive', 'Automotive', 1, now() FROM "Industry" WHERE "key" = 'other';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'other_nonprofit', 'Nonprofit', 2, now() FROM "Industry" WHERE "key" = 'other';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'other_beauty_wellness', 'Beauty and Wellness', 3, now() FROM "Industry" WHERE "key" = 'other';
INSERT INTO "BusinessCategory" ("id", "industryId", "key", "name", "position", "updatedAt") SELECT gen_random_uuid(), "id", 'other_general', 'Other', 4, now() FROM "Industry" WHERE "key" = 'other';

-- Templates, each with a published version 1
INSERT INTO "BusinessTemplate" ("id", "key", "name", "description", "industryId", "isDefault", "updatedAt") VALUES (gen_random_uuid(), 'general_business', 'General business', 'The essentials for any business: customers, enquiries, a sales pipeline and follow-ups, with communication and reports.', NULL, true, now());
INSERT INTO "BusinessTemplateVersion" ("id", "templateId", "version", "status", "definition", "notes", "publishedAt") SELECT gen_random_uuid(), "id", 1, 'PUBLISHED', '{"modules":{"required":["crm","leads","pipeline","followups","tasks","team"],"recommended":["communication","reports","workflows"],"optional":["appointments","marketing","integrations","payments","support","ai_agents"]},"sizeRules":{"MEDIUM":{"addRecommended":["integrations","marketing"]},"LARGE":{"addRecommended":["integrations","marketing"]},"ENTERPRISE":{"addRecommended":["integrations","marketing"]}},"workflows":[{"key":"new_enquiry_callback","name":"Call every new enquiry back","description":"Creates a follow-up for the lead''s owner, due two hours after the enquiry arrives.","module":"workflows","approvalRequired":true,"automation":{"trigger":"LEAD_CREATED","conditions":{},"actions":[{"type":"CREATE_TASK","title":"Call the new enquiry back","dueInHours":2,"assignTo":"LEAD_OWNER"}]}}],"aiAgents":[{"key":"enquiry_assistant","name":"Enquiry assistant","description":"Drafts a first reply to each new enquiry for a team member to check and send.","capabilities":["draft_message"],"forbidden":["send_without_approval","change_records"],"requiresApproval":true}],"roles":[{"key":"sales_executive","name":"Sales executive","description":"Works enquiries and follow-ups","permissions":["records.write"]},{"key":"operations_manager","name":"Operations manager","description":"Runs the team''s day-to-day work and reports","permissions":["records.write","customers.import","customers.export","reports.insights","reports.spend","audit.view"],"sizes":["SMALL","MEDIUM","LARGE","ENTERPRISE"]}],"dashboardWidgets":["customers","open_leads","followups_due","channels"],"integrations":[{"key":"website_form","name":"Website enquiry form","module":"leads"},{"key":"email_ses","name":"Email","module":"communication"},{"key":"whatsapp","name":"WhatsApp Business (Meta)","module":"communication"}],"settings":{"country":"IN","currency":"INR","timezone":"Asia/Kolkata","pipelineStages":[{"key":"new_lead","name":"New Lead","outcome":"OPEN"},{"key":"contacted","name":"Contacted","outcome":"OPEN"},{"key":"interested","name":"Interested","outcome":"OPEN"},{"key":"follow-up","name":"Follow-up","outcome":"OPEN"},{"key":"converted","name":"Converted","outcome":"WON"},{"key":"lost","name":"Lost","outcome":"LOST"}],"leadSources":["Walk-in","Phone call","WhatsApp","Website","Instagram","Facebook","Google Ads","Referral","Manual entry","CSV import"],"recordNotice":"Keep notes to what your team needs to follow up. Do not enter sensitive personal information."}}'::jsonb, 'Initial version', now() FROM "BusinessTemplate" WHERE "key" = 'general_business';
INSERT INTO "BusinessTemplate" ("id", "key", "name", "description", "industryId", "isDefault", "updatedAt") VALUES (gen_random_uuid(), 'healthcare_clinic', 'Clinic', 'For clinics that turn enquiries into appointments: consent-aware patient messaging, appointment booking and follow-ups.', (SELECT "id" FROM "Industry" WHERE "key" = 'healthcare'), false, now());
INSERT INTO "BusinessTemplateVersion" ("id", "templateId", "version", "status", "definition", "notes", "publishedAt") SELECT gen_random_uuid(), "id", 1, 'PUBLISHED', '{"modules":{"required":["crm","leads","pipeline","followups","tasks","team"],"recommended":["communication","appointments","marketing","reports","workflows","payments","support","ai_agents"],"optional":["integrations"]},"sizeRules":{"MICRO":{"removeRecommended":["marketing"]},"MEDIUM":{"addRecommended":["integrations"]},"LARGE":{"addRecommended":["integrations"]},"ENTERPRISE":{"addRecommended":["integrations"]}},"workflows":[{"key":"new_enquiry_callback","name":"Call every new enquiry back","description":"Creates a follow-up for the lead''s owner, due two hours after the enquiry arrives.","module":"workflows","approvalRequired":true,"automation":{"trigger":"LEAD_CREATED","conditions":{},"actions":[{"type":"CREATE_TASK","title":"Call the new enquiry back","dueInHours":2,"assignTo":"LEAD_OWNER"}]}},{"key":"website_enquiry_priority","name":"Prioritise website enquiries","description":"Website enquiries are usually ready to book: they are marked high priority.","module":"workflows","approvalRequired":true,"automation":{"trigger":"LEAD_CREATED","conditions":{"sources":["Website"]},"actions":[{"type":"SET_PRIORITY","priority":"HIGH"}]}},{"key":"interested_offer_slots","name":"Offer appointment times to interested enquiries","description":"When a lead moves to Interested, creates a follow-up to share appointment times within a day.","module":"workflows","approvalRequired":true,"automation":{"trigger":"LEAD_STAGE_CHANGED","conditions":{"toStageKey":"interested"},"actions":[{"type":"CREATE_TASK","title":"Share appointment times","dueInHours":24,"assignTo":"LEAD_OWNER"}]}}],"aiAgents":[{"key":"enquiry_assistant","name":"Enquiry assistant","description":"Drafts a first reply to each new enquiry for the front desk to check and send.","capabilities":["draft_message"],"forbidden":["clinical_advice","diagnosis","prescribing","send_without_approval","change_records"],"requiresApproval":true},{"key":"followup_coach","name":"Follow-up coach","description":"Suggests who to call next from overdue follow-ups and missed appointments.","capabilities":["suggest_task"],"forbidden":["clinical_advice","send_without_approval","change_records"],"requiresApproval":true},{"key":"insights_analyst","name":"Insights analyst","description":"A weekly plain-English summary of enquiries, conversions and show-ups, from totals only.","capabilities":["read_aggregates"],"forbidden":["read_customer_records","clinical_advice"],"requiresApproval":false}],"roles":[{"key":"front_desk","name":"Front desk","description":"Answers enquiries, books appointments and records walk-ins","permissions":["records.write"]},{"key":"telecaller","name":"Tele-caller","description":"Calls enquiries back and works the follow-up list","permissions":["records.write"],"sizes":["SMALL","MEDIUM","LARGE","ENTERPRISE"]},{"key":"clinic_manager","name":"Clinic manager","description":"Runs the front office, campaigns and reports","permissions":["records.write","customers.import","customers.export","campaigns.manage","reports.insights","reports.spend","audit.view"],"sizes":["SMALL","MEDIUM","LARGE","ENTERPRISE"]}],"dashboardWidgets":["customers","open_leads","followups_due","appointments_today","show_up_rate","channels"],"integrations":[{"key":"whatsapp","name":"WhatsApp Business (Meta)","module":"communication"},{"key":"sms_msg91","name":"SMS (MSG91, DLT templates)","module":"communication"},{"key":"email_ses","name":"Email","module":"communication"},{"key":"website_form","name":"Website enquiry form","module":"leads"}],"settings":{"country":"IN","currency":"INR","timezone":"Asia/Kolkata","pipelineStages":[{"key":"new_lead","name":"New enquiry","outcome":"OPEN"},{"key":"contacted","name":"Contacted","outcome":"OPEN"},{"key":"interested","name":"Interested","outcome":"OPEN"},{"key":"appointment_booked","name":"Appointment booked","outcome":"OPEN"},{"key":"converted","name":"Visited","outcome":"WON"},{"key":"lost","name":"Lost","outcome":"LOST"}],"leadSources":["Walk-in","Phone call","WhatsApp","Website","Instagram","Facebook","Google Ads","Referral","Manual entry","CSV import"],"recordNotice":"Do not enter medical or treatment information."}}'::jsonb, 'Initial version', now() FROM "BusinessTemplate" WHERE "key" = 'healthcare_clinic';
UPDATE "BusinessCategory" SET "templateId" = (SELECT "id" FROM "BusinessTemplate" WHERE "key" = 'healthcare_clinic') WHERE "key" = 'healthcare_clinic';
RESET ROLE;
