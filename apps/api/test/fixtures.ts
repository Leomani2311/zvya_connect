// Test fixtures. Run with `pnpm test` (root). Tests are compiled with tsc together with src/
// (into test-dist/) because Nest's dependency injection needs tsc's decorator metadata.
import { createHash, randomUUID } from "node:crypto";
import { prisma, runAsSystem, withAppendOnlyLifted, type MembershipRole } from "@zyva/database";
import { createOrganisationDefaults } from "../src/modules/core/defaults.js";
import { LIMIT_ENTRIES } from "../src/modules/core/entitlement-registry.js";
import { FEATURE_KEYS } from "../src/modules/core/features.js";
import { newToken } from "../src/modules/core/tokens.js";

export type Tenant = {
  label: string;
  organisationId: string;
  userId: string;
  branchId: string;
  /** Cookie header for the owner's session. */
  cookie: string;
};

const created = { organisationIds: new Set<string>(), userIds: new Set<string>(), planIds: new Set<string>(), roleIds: new Set<string>(), catalogueItemIds: new Set<string>() };
export function trackPlan(planId: string) { created.planIds.add(planId); }
export function trackPlatformRole(roleId: string) { created.roleIds.add(roleId); }
/** A catalogue item a test made; removed (with its versions and prices) after subscriptions. */
export function trackCatalogueItem(itemId: string) { created.catalogueItemIds.add(itemId); }

/** An organisation with an owner who has a signed-in session, plus default pipeline, stages and sources. */
export async function createTenant(label: string): Promise<Tenant> {
  const { token, tokenHash } = newToken();
  const email = `rls-test+${randomUUID()}@example.test`;
  return runAsSystem(() => prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, emailNormalized: email, fullName: `${label} Owner`, passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() } });
    const organisation = await tx.organisation.create({ data: { name: `${label} Clinic (test)` } });
    created.organisationIds.add(organisation.id);
    created.userIds.add(user.id);
    await tx.membership.create({ data: { organisationId: organisation.id, userId: user.id, role: "OWNER", status: "ACTIVE" } });
    const branch = await tx.branch.create({ data: { organisationId: organisation.id, name: "Main branch" } });
    await createOrganisationDefaults(tx, organisation.id);
    await tx.session.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
    return { label, organisationId: organisation.id, userId: user.id, branchId: branch.id, cookie: `zyva_session=${token}` };
  }));
}

/** Another signed-in member of an existing organisation, with a built-in or custom role. */
export async function createMember(tenant: Tenant, role: MembershipRole, customRoleId?: string) {
  const { token, tokenHash } = newToken();
  const email = `rls-test+${randomUUID()}@example.test`;
  return runAsSystem(() => prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, emailNormalized: email, fullName: `${tenant.label} ${role.toLowerCase()}`, passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() } });
    created.userIds.add(user.id);
    const membership = await tx.membership.create({ data: { organisationId: tenant.organisationId, userId: user.id, role, customRoleId: customRoleId ?? null, status: "ACTIVE" } });
    await tx.session.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
    return { ...tenant, label: `${tenant.label} ${role}`, userId: user.id, membershipId: membership.id, email, cookie: `zyva_session=${token}` };
  }));
}

/** Records an organisation created by a test some other way (e.g. through the API) so cleanup removes it. */
export function trackOrganisation(organisationId: string) { created.organisationIds.add(organisationId); }
export function trackUser(userId: string) { created.userIds.add(userId); }

/**
 * Puts at least one row in every tenant-owned table for the organisation (createTenant already
 * adds the membership, branch, pipeline, stages and sources), so isolation can be checked table
 * by table. Returns the customer it created.
 */
export async function populateEveryTable(tenant: Tenant) {
  const o = tenant.organisationId;
  const tag = randomUUID().slice(0, 8);
  return runAsSystem(() => prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findFirstOrThrow({ where: { organisationId: o, userId: tenant.userId } });
    const stage = await tx.leadStage.findFirstOrThrow({ where: { organisationId: o }, orderBy: { position: "asc" } });
    await tx.role.create({ data: { organisationId: o, name: `Role ${tag}`, permissions: ["records.write"] } });
    await tx.teamCategory.create({ data: { organisationId: o, name: `Team ${tag}` } });
    const shift = await tx.shift.create({ data: { organisationId: o, name: `Shift ${tag}`, startTime: "09:00", endTime: "17:00", days: [1, 2, 3, 4, 5] } });
    await tx.shiftAssignment.create({ data: { organisationId: o, shiftId: shift.id, membershipId: membership.id } });
    const customer = await tx.customer.create({ data: { organisationId: o, fullName: `${tenant.label} Everything`, email: `every-${tag}@example.test`, emailNormalized: `every-${tag}@example.test` } });
    const tagRow = await tx.tag.create({ data: { organisationId: o, name: `Tag ${tag}` } });
    await tx.customerTag.create({ data: { organisationId: o, customerId: customer.id, tagId: tagRow.id } });
    await tx.consentRecord.create({ data: { organisationId: o, customerId: customer.id, channel: "EMAIL", purpose: "Marketing messages", action: "GRANTED", source: "Test", occurredAt: new Date() } });
    await tx.customFieldDefinition.create({ data: { organisationId: o, entity: "CUSTOMER", key: `k_${tag}`, label: "Test field", type: "TEXT" } });
    await tx.appointment.create({ data: { organisationId: o, customerId: customer.id, title: "Test visit", startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000) } });
    const lead = await tx.lead.create({ data: { organisationId: o, customerId: customer.id, stageId: stage.id, source: "Walk-in" } });
    await tx.leadEvent.create({ data: { organisationId: o, leadId: lead.id, eventType: "CREATED" } });
    await tx.followUpTask.create({ data: { organisationId: o, customerId: customer.id, title: "Test follow-up", dueAt: new Date(Date.now() + 3_600_000) } });
    await tx.auditLog.create({ data: { organisationId: o, action: "test.populated", objectType: "Organisation" } });
    await tx.integrationEvent.create({ data: { organisationId: o, provider: "META_WHATSAPP", providerEventId: `test-${randomUUID()}`, payloadDigest: "-" } });
    const rule = await tx.automationRule.create({ data: { organisationId: o, name: `Rule ${tag}`, trigger: "LEAD_CREATED", actions: [] } });
    const version = await tx.businessTemplateVersion.findFirstOrThrow({ where: { status: "PUBLISHED", template: { isDefault: true } }, select: { id: true, templateId: true } });
    await tx.organisationProfile.create({ data: { organisationId: o, templateId: version.templateId, templateVersionId: version.id, industryKey: "other", categoryKey: "other_general", businessSize: "MICRO", employeeCount: 3, locationCount: 1, country: "IN", currency: "INR", configuration: {} } });
    // Every available module on, so a populated organisation keeps all its features.
    const modules = await tx.platformModule.findMany({ where: { availability: "AVAILABLE" }, select: { key: true } });
    await tx.organisationModule.createMany({ data: modules.map((m) => ({ organisationId: o, moduleKey: m.key, status: "ENABLED" as const })) });
    await tx.organisationWorkflow.create({ data: { organisationId: o, kind: "AUTOMATION", presetKey: `preset_${tag}`, name: "Test preset", moduleKey: "workflows", status: "PENDING_APPROVAL", definition: {}, automationRuleId: rule.id } });
    await tx.sourceSpend.create({ data: { organisationId: o, source: "Google Ads", month: new Date(Date.UTC(2026, 0, 1)), amountPaise: 100n } });
    await tx.channelConfig.create({ data: { organisationId: o, channel: "EMAIL", provider: "test", sender: `sender-${tag}@example.test` } });
    const template = await tx.messageTemplate.create({ data: { organisationId: o, name: `Template ${tag}`, channel: "EMAIL", purpose: "SERVICE", body: "Hello" } });
    await tx.message.create({ data: { organisationId: o, customerId: customer.id, channel: "EMAIL", purpose: "SERVICE", toAddress: customer.email!, body: "Hello" } });
    await tx.aiSettings.create({ data: { organisationId: o, provider: "OPENAI", replySuggestions: true } });
    await tx.aiProviderKey.create({ data: { organisationId: o, provider: "OPENAI", keyEnc: "sealed", keyHint: "ab12", model: "test-model" } });
    await tx.knowledgeFile.create({ data: { organisationId: o, kind: "DOCUMENT", name: "Brochure.pdf", contentType: "application/pdf", byteSize: 10, sha256: "0".repeat(64), storageKey: `orgs/${o}/knowledge/${randomUUID()}`, textStatus: "EXTRACTED", text: "About us", textChars: 8 } });
    const conversation = await tx.conversation.create({ data: { organisationId: o, customerId: customer.id, channel: "WHATSAPP", lastInboundAt: new Date(), unreadCount: 1 } });
    await tx.message.create({ data: { organisationId: o, customerId: customer.id, conversationId: conversation.id, channel: "WHATSAPP", purpose: "SERVICE", direction: "INBOUND", status: "RECEIVED", toAddress: "+919876500000", body: "Is the shop open on Sunday?" } });
    await tx.campaign.create({ data: { organisationId: o, name: `Campaign ${tag}`, channel: "EMAIL", templateId: template.id } });
    await tx.webhookEndpoint.create({ data: { organisationId: o, url: "https://example.test/hook", secretEnc: "test", events: [] } });
    await tx.apiKey.create({ data: { organisationId: o, name: `Key ${tag}`, prefix: `zk_${tag}`, keyHash: randomUUID(), scopes: [] } });
    await tx.outboxJob.create({ data: { organisationId: o, type: "message.send", payload: { messageId: randomUUID() }, completedAt: new Date() } });
    await tx.organisationLimitOverride.create({ data: { organisationId: o, limitKey: "users", extra: 1, reason: "Fixture override" } });
    // A subscription that includes everything, unlimited, so a populated organisation keeps all its features.
    const everyModule = (await tx.platformModule.findMany({ select: { key: true } })).map((m) => m.key);
    const contents = { moduleKeys: everyModule, featureKeys: FEATURE_KEYS, limits: Object.fromEntries(Object.keys(LIMIT_ENTRIES).map((k) => [k, null])) };
    const catalogueItem = await tx.catalogueItem.create({ data: { kind: "PLAN", code: `fx-${tag}`, name: "Fixture plan", versions: { create: { version: 1, contents } } }, include: { versions: true } });
    created.catalogueItemIds.add(catalogueItem.id);
    const subscription = await tx.subscription.create({ data: { organisationId: o, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } });
    await tx.subscriptionItem.create({ data: { subscriptionId: subscription.id, organisationId: o, itemId: catalogueItem.id, versionId: catalogueItem.versions[0]!.id, kind: "PLAN", code: catalogueItem.code, name: catalogueItem.name } });
    await tx.subscriptionChange.create({ data: { subscriptionId: subscription.id, organisationId: o, action: "created", toStatus: "ACTIVE", reason: "Fixture subscription" } });
    const order = await tx.paymentOrder.create({ data: { organisationId: o, orderId: `zc_fx_${tag}`, purpose: "NEW", mode: "TEST", interval: "MONTHLY", lines: [], netPaise: 10_000, gstPaise: 1_800, totalPaise: 11_800, gstRateBasisPoints: 1800, customerPhone: "9876543210", status: "CANCELLED" } });
    await tx.billingProfile.create({ data: { organisationId: o, legalName: `${tenant.label} Pvt Ltd`, addressLine1: "1 Test Road", city: "Bengaluru", stateCode: "29", postalCode: "560001" } });
    // An invoice outside any real series (a 1999 "year"), so the numbering is not touched.
    const invoice = await tx.invoice.create({ data: { organisationId: o, paymentOrderId: order.id, number: `FX/${tag}`, financialYear: "1999-00", sequence: Math.floor(Math.random() * 1e9) + 1, seller: {}, buyer: {}, placeOfSupply: "29", taxSplit: "CGST_SGST", lines: [], taxablePaise: 10_000, cgstPaise: 900, sgstPaise: 900, igstPaise: 0, totalPaise: 11_800, gstRateBasisPoints: 1800 } });
    await tx.companyKnowledge.create({ data: { organisationId: o, about: `${tenant.label} sells things`, revision: 3, publishedRevision: 3 } });
    const product = await tx.knowledgeProduct.create({ data: { organisationId: o, name: "Standard service", painPoints: ["Slow service"], position: 1 } });
    const story = await tx.knowledgeStory.create({ data: { organisationId: o, kind: "RESULT", story: `${tenant.label} helped 40 customers`, position: 1 } });
    // A 1x1 PNG is enough for isolation checks (the API refuses logos under 16 px, the table does not).
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
    const ads = await tx.adLeadConnection.create({ data: { organisationId: o, platform: "GOOGLE_ADS", keyHash: "0".repeat(64), keyHint: "0000", sourceName: "Google Ads" } });
    await tx.adLeadReceipt.create({ data: { organisationId: o, connectionId: ads.id, externalId: `fx-${tag}` } });
    await tx.placesConnection.create({ data: { organisationId: o, keyEnc: "sealed-test-value", keyHint: "0000" } });
    const prospectList = await tx.prospectList.create({ data: { organisationId: o, name: `List ${tag}` } });
    await tx.prospect.create({ data: { organisationId: o, listId: prospectList.id, placeId: `ChIJfixture${tag}` } });
    await tx.feedbackSettings.create({ data: { organisationId: o } });
    await tx.feedbackRequest.create({ data: { organisationId: o, customerId: customer.id, trigger: "LEAD_WON", leadId: lead.id, sendAt: new Date(Date.now() + 86_400_000) } });
    await tx.organisationLogo.create({ data: { organisationId: o, contentType: "image/png", data: new Uint8Array(png), byteSize: png.length, sha256: createHash("sha256").update(png).digest("hex") } });
    await tx.knowledgePublication.create({ data: { organisationId: o, version: 1, revision: 3, content: { displayName: null, industry: "", companySize: null, linkedin: null, about: `${tenant.label} sells things`, details: "", customers: "", faqs: [], tone: "", avoid: "", website: null, bookingLink: null, phone: null,
      products: [{ id: product.id, name: product.name, description: "", price: "", valueProposition: "", painPoints: product.painPoints, features: [] }],
      stories: [{ id: story.id, kind: "RESULT", title: "", customer: "", story: story.story, outcomes: [] }] } } });
    const paid = await tx.paymentOrder.create({ data: { organisationId: o, orderId: `zm_fx_${tag}`, purpose: "NEW", method: "MANUAL", reference: `FX-${tag}`, interval: "MONTHLY", lines: [], netPaise: 10_000, gstPaise: 1_800, totalPaise: 11_800, gstRateBasisPoints: 1800, status: "PAID", paidAt: new Date() } });
    const refund = await tx.refund.create({ data: { organisationId: o, paymentOrderId: paid.id, refundId: `zr_fx_${tag}`, method: "MANUAL", reference: `FX-BACK-${tag}`, amountPaise: 1_180, netPaise: 1_000, gstPaise: 180, reason: "Fixture refund", endSubscription: false, status: "SUCCEEDED", completedAt: new Date(), requestedByUserId: tenant.userId } });
    await tx.creditNote.create({ data: { organisationId: o, refundId: refund.id, invoiceId: invoice.id, number: `FC/${tag}`.slice(0, 16), financialYear: "1999-00", sequence: Math.floor(Math.random() * 1e9) + 1, reason: "Fixture refund", seller: {}, buyer: {}, placeOfSupply: "29", taxSplit: "CGST_SGST", lines: [], taxablePaise: 1_000, cgstPaise: 90, sgstPaise: 90, igstPaise: 0, totalPaise: 1_180, gstRateBasisPoints: 1800 } });
    await tx.tenantAccessGrant.create({ data: { organisationId: o, userId: tenant.userId, reason: "Test access (fixture)", expiresAt: new Date(Date.now() + 60_000), endedAt: new Date() } });
    return customer;
  }));
}

// Children before parents (foreign keys are ON DELETE RESTRICT).
const TENANT_TABLES = [
  "AdLeadReceipt", "AdLeadConnection", "KnowledgeFile", "AiSettings", "AiProviderKey", "OrganisationLogo", "KnowledgePublication", "KnowledgeStory", "KnowledgeProduct", "CompanyKnowledge", "CreditNote", "Refund", "Invoice", "BillingProfile", "PaymentOrder", "SubscriptionChange", "SubscriptionItem", "Subscription", "OrganisationStatusChange", "OrganisationNote", "OrganisationLimitOverride", "TenantAccessGrant", "OutboxJob", "AuditLog", "LeadEvent", "Message", "Conversation", "Campaign", "MessageTemplate", "Appointment", "FollowUpTask",
  "ConsentRecord", "CustomerTag", "Tag", "Lead", "Customer", "LeadStage", "Pipeline", "LeadSource",
  "OrganisationWorkflow", "OrganisationModule", "OrganisationProfile",
  "CustomFieldDefinition", "AutomationRule", "SourceSpend", "ChannelConfig", "WebhookEndpoint", "ApiKey",
  "ShiftAssignment", "Shift", "Membership", "Role", "TeamCategory", "Branch", "IntegrationEvent",
];

/** Deletes everything the tests created, so they can run against a development database. */
export async function cleanupTenants() {
  const userIds = [...created.userIds];
  if (!created.organisationIds.size && !userIds.length && !created.planIds.size && !created.catalogueItemIds.size) return;
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    // Also organisations a test user created through the API, even if the test failed before tracking them.
    const memberships = await tx.membership.findMany({ where: { userId: { in: userIds }, role: "OWNER" }, select: { organisationId: true } });
    const organisationIds = [...new Set([...created.organisationIds, ...memberships.map((m) => m.organisationId)])];
    // Audit and consent rows are append-only; the tests' role owns the tables, so it may lift that here.
    // Subscriptions and their items are records of sales: never deleted (triggers). The tests'
    // role owns the tables, so it lifts those triggers here, inside this one transaction.
    await tx.$executeRawUnsafe(`ALTER TABLE "Subscription" DISABLE TRIGGER zyva_subscription_rules`);
    await tx.$executeRawUnsafe(`ALTER TABLE "SubscriptionItem" DISABLE TRIGGER zyva_subscription_item_rules`);
    // Payment orders are records of payments: never deleted either (trigger), lifted the same way.
    await tx.$executeRawUnsafe(`ALTER TABLE "PaymentOrder" DISABLE TRIGGER zyva_payment_order_rules`);
    await tx.$executeRawUnsafe(`ALTER TABLE "Refund" DISABLE TRIGGER zyva_refund_rules`);
    await withAppendOnlyLifted(tx, async () => {
      // Cashfree webhook events name an order, not an organisation.
      await tx.$executeRawUnsafe(`DELETE FROM "PaymentEvent" WHERE "orderId" IN (SELECT "orderId" FROM "PaymentOrder" WHERE "organisationId" = ANY($1::uuid[]))`, organisationIds);
      for (const table of TENANT_TABLES) {
        await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "organisationId" = ANY($1::uuid[])`, organisationIds);
      }
      await tx.$executeRawUnsafe(`DELETE FROM "TenantAccessGrant" WHERE "userId" = ANY($1::uuid[])`, userIds);
      await tx.$executeRawUnsafe(`DELETE FROM "PlatformAuditLog" WHERE "actorUserId" = ANY($1::uuid[]) OR "tenantId" = ANY($2::uuid[]) OR "targetId" = ANY($1::uuid[])`, userIds, organisationIds);
      await tx.$executeRawUnsafe(`DELETE FROM "LoginEvent" WHERE "userId" = ANY($1::uuid[]) OR "email" LIKE 'rls-test+%'`, userIds);
    });
    // Admin team invitations the test admins sent, and their queued emails.
    await tx.$executeRawUnsafe(`DELETE FROM "OutboxJob" WHERE "type" = 'email.platform_invitation' AND payload->>'invitationId' IN (SELECT "id"::text FROM "PlatformAdminInvitation" WHERE "invitedById" = ANY($1::uuid[]))`, userIds);
    await tx.$executeRawUnsafe(`DELETE FROM "PlatformAdminInvitation" WHERE "invitedById" = ANY($1::uuid[]) OR "acceptedUserId" = ANY($1::uuid[])`, userIds);
    await tx.$executeRawUnsafe(`DELETE FROM "PlatformAdmin" WHERE "userId" = ANY($1::uuid[])`, userIds);
    await tx.$executeRawUnsafe(`DELETE FROM "OnboardingSession" WHERE "userId" = ANY($1::uuid[])`, userIds);
    await tx.$executeRawUnsafe(`DELETE FROM "PlatformRole" WHERE "id" = ANY($1::uuid[])`, [...created.roleIds]);
    await tx.$executeRawUnsafe(`DELETE FROM "Organisation" WHERE "id" = ANY($1::uuid[])`, organisationIds);
    await tx.$executeRawUnsafe(`DELETE FROM "Plan" WHERE "id" = ANY($1::uuid[])`, [...created.planIds]);
    await tx.$executeRawUnsafe(`ALTER TABLE "Subscription" ENABLE TRIGGER zyva_subscription_rules`);
    await tx.$executeRawUnsafe(`ALTER TABLE "SubscriptionItem" ENABLE TRIGGER zyva_subscription_item_rules`);
    await tx.$executeRawUnsafe(`ALTER TABLE "PaymentOrder" ENABLE TRIGGER zyva_payment_order_rules`);
    await tx.$executeRawUnsafe(`ALTER TABLE "Refund" ENABLE TRIGGER zyva_refund_rules`);
    // Catalogue items the tests made (drafts only, so their versions can go).
    await tx.$executeRawUnsafe(`DELETE FROM "CataloguePrice" WHERE "itemId" = ANY($1::uuid[]) AND "effectiveFrom" > now()`, [...created.catalogueItemIds]);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueVersion" WHERE "itemId" = ANY($1::uuid[]) AND "status" = 'DRAFT'`, [...created.catalogueItemIds]);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueItem" WHERE "id" = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM "CatalogueVersion" v WHERE v."itemId" = "CatalogueItem"."id")`, [...created.catalogueItemIds]);
    // Account-email jobs belong to no organisation: they name the user in their payload.
    await tx.$executeRawUnsafe(`DELETE FROM "OutboxJob" WHERE "organisationId" IS NULL AND payload->>'userId' = ANY($1::text[])`, userIds);
    await tx.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1::uuid[])`, userIds);
  }, { timeout: 30_000 }));
  created.organisationIds.clear();
  created.userIds.clear();
  created.planIds.clear();
  created.roleIds.clear();
  created.catalogueItemIds.clear();
}
