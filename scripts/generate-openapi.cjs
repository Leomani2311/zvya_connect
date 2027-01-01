// Generates docs/openapi.yaml from the route table below: node scripts/generate-openapi.cjs
// apps/api/test/openapi.test.ts fails when a controller route is missing from docs/openapi.yaml.
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[2] ?? path.join(__dirname, "..", "docs", "openapi.yaml");

// [method, path, auth, permission or scope, summary, request body fields (optional)]
// auth: public | session | tenant (session + active membership) | apikey | meta | admin (admin console session)
const R = [
  ["post", "/auth/register", "public", "", "Create an account only; the organisation comes from onboarding (5/min per IP)", "fullName, email, password (12-128); organisationName is accepted and ignored"],
  ["post", "/auth/verify-email", "public", "", "Confirm the email address with the emailed token", "token"],
  ["post", "/auth/resend-verification", "public", "", "Send a new verification email (always 202; no account enumeration)", "email"],
  ["post", "/auth/forgot-password", "public", "", "Email a 1-hour password reset link (always 202)", "email"],
  ["post", "/auth/reset-password", "public", "", "Set a new password with a reset token; ends every session and lifts a lockout", "token, password"],
  ["post", "/auth/login", "public", "", "Sign in (5/min per IP). Returns a session cookie, or `mfaRequired` + `mfaToken`. 5 failed attempts lock the account (1, 2, 4 … 30 min, answered 429)", "email, password"],
  ["post", "/auth/mfa/verify", "public", "", "Second sign-in step: TOTP or recovery code. 5 codes per challenge; one session per challenge", "mfaToken, code"],
  ["post", "/auth/mfa/setup", "session", "", "Start MFA setup: returns secret, otpauth URL and QR code"],
  ["post", "/auth/mfa/enable", "session", "", "Turn MFA on with a code from the app; returns recovery codes once; ends other sessions", "code"],
  ["post", "/auth/mfa/disable", "session", "", "Turn MFA off (password and a code required); ends other sessions", "password, code"],
  ["post", "/auth/change-password", "session", "", "Change the password (current one required); ends every other session", "currentPassword, newPassword"],
  ["get", "/auth/sessions", "session", "", "List the user's signed-in sessions (device, signed in, last active, current)"],
  ["post", "/auth/sessions/revoke-others", "session", "", "Sign out every other session"],
  ["delete", "/auth/sessions/{id}", "session", "", "Sign out one other session of the user"],
  ["post", "/auth/logout", "public", "", "End the current session and clear the cookie"],
  ["get", "/auth/me", "session", "", "Current user, MFA status, organisations, and onboarding in progress (to resume)"],
  ["post", "/invitations/lookup", "public", "", "Describe an invitation from its token (organisation, email, whether a password must be set)", "token"],
  ["post", "/invitations/accept", "public", "", "Accept an invitation. Accounts whose email was never verified must set a new password (pre-hijack protection)", "token, fullName?, password?"],

  ["get", "/onboarding/catalog", "session", "", "Industries with their categories and the template each uses, business sizes, modules and wizard steps"],
  ["get", "/onboarding/session", "session", "", "The caller's onboarding in progress (answers and step), or null"],
  ["put", "/onboarding/session", "session", "", "Autosave the answers so far (120/min); starts a session on first save. One in progress per user", "step, data { industryKey?, categoryKey?, sizing?, modules?, workflows?, aiAgents?, details? }"],
  ["delete", "/onboarding/session", "session", "", "Discard the onboarding in progress (kept as abandoned)"],
  ["post", "/onboarding/recommendation", "session", "", "Recommended modules, workflows, AI agents, roles and settings for a category and size", "categoryKey, sizing { employeeCount, locationCount, sizeOverride? }"],
  ["post", "/onboarding/complete", "session", "", "Create the organisation from the saved session in one transaction (10/min). Repeating returns the same organisation (`alreadyCreated`)", "sessionId, confirmed (true)"],

  ["get", "/organisations/{organisationId}/workspace", "tenant", "", "Template profile, modules with their state, and workflow and AI agent presets"],
  ["patch", "/organisations/{organisationId}/workspace/modules/{moduleKey}", "tenant", "settings.manage", "Switch a module on or off (dependencies checked both ways; modules not built yet are recorded as requested)", "enabled"],
  ["post", "/organisations/{organisationId}/workspace/workflows/{workflowId}/approve", "tenant", "settings.manage", "Approve a workflow preset: its automation rule starts running"],
  ["post", "/organisations/{organisationId}/workspace/workflows/{workflowId}/dismiss", "tenant", "settings.manage", "Dismiss a workflow preset; its automation rule stays off"],

  ["get", "/organisations/{organisationId}/access", "tenant", "", "The caller's role and permissions in this organisation"],
  ["get", "/organisations/{organisationId}/settings", "tenant", "", "Organisation profile, public lead key and privacy notice"],
  ["patch", "/organisations/{organisationId}/settings", "tenant", "settings.manage", "Update profile and privacy notice link/version", "name?, timezone?, industry?, gstin?, privacyNoticeUrl? (https), privacyNoticeVersion?"],
  ["get", "/organisations/{organisationId}/members", "tenant", "", "Active members (for assignment pickers)"],
  ["get", "/organisations/{organisationId}/branches", "tenant", "", "Branches"],
  ["post", "/organisations/{organisationId}/branches", "tenant", "settings.manage", "Create a branch", "name, city?, timezone?"],
  ["get", "/organisations/{organisationId}/analytics/dashboard", "tenant", "", "Dashboard figures"],

  ["get", "/organisations/{organisationId}/customers", "tenant", "", "List customers (search, filters, cursor; limit ≤ 100). Readable by every member (decision recorded in docs/SECURITY.md)"],
  ["post", "/organisations/{organisationId}/customers", "tenant", "records.write", "Create a customer. 409 with `existingCustomerId` if the phone or email already belongs to one", "fullName, phone?, email?, city?, source?, branchId?, assignedUserId?, customFields?"],
  ["get", "/organisations/{organisationId}/customers/export", "tenant", "customers.export", "Download all customers as CSV (audited before streaming; interruptions audited)"],
  ["get", "/organisations/{organisationId}/customers/duplicates", "tenant", "", "Groups of customers sharing a phone or email"],
  ["post", "/organisations/{organisationId}/customers/merge", "tenant", "customers.merge", "Merge duplicates into one customer; consent rows stay where given (linked by mergedIntoId)", "primaryId, duplicateIds"],
  ["post", "/organisations/{organisationId}/customers/import/preview", "tenant", "customers.import", "Validate a CSV (as JSON text, ≤ 3 MB) and preview the import", "csv, mapping"],
  ["post", "/organisations/{organisationId}/customers/import", "tenant", "customers.import", "Import the previewed CSV", "csv, mapping"],
  ["get", "/organisations/{organisationId}/customers/{customerId}", "tenant", "", "Customer profile with tags, consents (including merged customers'), leads and open tasks"],
  ["patch", "/organisations/{organisationId}/customers/{customerId}", "tenant", "records.write", "Update a customer"],
  ["delete", "/organisations/{organisationId}/customers/{customerId}", "tenant", "customers.delete", "Soft-delete a customer"],
  ["get", "/organisations/{organisationId}/customers/{customerId}/consents", "tenant", "", "Consent history (append-only), including customers merged into this one"],
  ["post", "/organisations/{organisationId}/customers/{customerId}/consents", "tenant", "records.write", "Record a consent grant or withdrawal (new row; never edits)", "channel, purpose, action, source, occurredAt, evidenceRef?, policyVersion?"],
  ["get", "/organisations/{organisationId}/customers/{customerId}/messages", "tenant", "", "Messages sent to the customer"],

  ["get", "/organisations/{organisationId}/leads", "tenant", "", "List leads (filters, cursor; limit ≤ 200)"],
  ["post", "/organisations/{organisationId}/leads", "tenant", "records.write", "Create a lead for an existing customer"],
  ["post", "/organisations/{organisationId}/leads/quick", "tenant", "records.write", "Create a lead, finding or creating the customer by phone/email (serialised per contact)", "fullName, phone? | email?, source, pipelineId?, priority?, branchId?, assignedUserId?, teamCategoryId?, customFields?"],
  ["get", "/organisations/{organisationId}/leads/{leadId}", "tenant", "", "Lead with history"],
  ["patch", "/organisations/{organisationId}/leads/{leadId}", "tenant", "records.write", "Move stage, assign, set priority, follow-up date or outcome", "stageId?, assignedUserId?, teamCategoryId?, priority?, followUpAt?, status?, lostReason?, customFields?"],
  ["get", "/organisations/{organisationId}/tasks", "tenant", "", "Follow-up tasks (status, due range, limit)"],
  ["post", "/organisations/{organisationId}/tasks", "tenant", "records.write", "Create a follow-up task"],
  ["patch", "/organisations/{organisationId}/tasks/{taskId}", "tenant", "records.write", "Update or complete a task"],
  ["get", "/organisations/{organisationId}/appointments", "tenant", "", "Appointments in a date range"],
  ["get", "/organisations/{organisationId}/appointments/availability", "tenant", "", "Free slots for a staff member or branch"],
  ["post", "/organisations/{organisationId}/appointments", "tenant", "records.write", "Book an appointment"],
  ["patch", "/organisations/{organisationId}/appointments/{appointmentId}", "tenant", "records.write", "Reschedule, change status or notes"],

  ["get", "/organisations/{organisationId}/stages", "tenant", "", "Stages of the default (or given) pipeline"],
  ["get", "/organisations/{organisationId}/pipelines", "tenant", "", "Pipelines with stages"],
  ["post", "/organisations/{organisationId}/pipelines", "tenant", "settings.manage", "Create a pipeline"],
  ["patch", "/organisations/{organisationId}/pipelines/{pipelineId}", "tenant", "settings.manage", "Rename, archive or make default"],
  ["post", "/organisations/{organisationId}/pipelines/{pipelineId}/stages", "tenant", "settings.manage", "Add a stage"],
  ["put", "/organisations/{organisationId}/pipelines/{pipelineId}/stage-order", "tenant", "settings.manage", "Reorder stages"],
  ["patch", "/organisations/{organisationId}/stages/{stageId}", "tenant", "settings.manage", "Rename or change a stage"],
  ["delete", "/organisations/{organisationId}/stages/{stageId}", "tenant", "settings.manage", "Delete a stage; its leads move to moveToStageId (a pipeline keeps at least two stages and one open stage)"],
  ["get", "/organisations/{organisationId}/lead-sources", "tenant", "", "Lead sources"],
  ["post", "/organisations/{organisationId}/lead-sources", "tenant", "settings.manage", "Add a lead source"],
  ["patch", "/organisations/{organisationId}/lead-sources/{sourceId}", "tenant", "settings.manage", "Rename or archive a lead source"],
  ["get", "/organisations/{organisationId}/custom-fields", "tenant", "", "Custom field definitions"],
  ["post", "/organisations/{organisationId}/custom-fields", "tenant", "settings.manage", "Define a custom field"],
  ["patch", "/organisations/{organisationId}/custom-fields/{fieldId}", "tenant", "settings.manage", "Change or archive a custom field"],
  ["get", "/organisations/{organisationId}/automations", "tenant", "", "Automation rules"],
  ["post", "/organisations/{organisationId}/automations", "tenant", "settings.manage", "Create an automation rule"],
  ["patch", "/organisations/{organisationId}/automations/{ruleId}", "tenant", "settings.manage", "Change or pause a rule"],
  ["delete", "/organisations/{organisationId}/automations/{ruleId}", "tenant", "settings.manage", "Delete a rule"],

  ["get", "/organisations/{organisationId}/team", "tenant", "", "Members, invitations, roles, categories, shifts and the permission catalogue"],
  ["post", "/organisations/{organisationId}/team/members", "tenant", "team.manage", "Invite a person (cannot grant more than the caller holds)", "fullName, email, role, customRoleId?, teamCategoryId?, branchId?, shiftIds?"],
  ["post", "/organisations/{organisationId}/team/members/{membershipId}/resend-invite", "tenant", "team.manage", "Send a new invitation link (the old one stops working)"],
  ["patch", "/organisations/{organisationId}/team/members/{membershipId}", "tenant", "team.manage", "Change a member's role, category, branch or shifts"],
  ["delete", "/organisations/{organisationId}/team/members/{membershipId}", "tenant", "team.manage", "Remove a member or cancel an invitation"],
  ["post", "/organisations/{organisationId}/team/roles", "tenant", "owner", "Create a custom role (owner only)"],
  ["patch", "/organisations/{organisationId}/team/roles/{roleId}", "tenant", "owner", "Change a custom role (owner only)"],
  ["delete", "/organisations/{organisationId}/team/roles/{roleId}", "tenant", "owner", "Delete a custom role nobody holds (owner only)"],
  ["post", "/organisations/{organisationId}/team/categories", "tenant", "team.manage", "Create a team category"],
  ["patch", "/organisations/{organisationId}/team/categories/{categoryId}", "tenant", "team.manage", "Change a team category"],
  ["delete", "/organisations/{organisationId}/team/categories/{categoryId}", "tenant", "team.manage", "Delete a team category"],
  ["post", "/organisations/{organisationId}/team/shifts", "tenant", "team.manage", "Create a shift"],
  ["patch", "/organisations/{organisationId}/team/shifts/{shiftId}", "tenant", "team.manage", "Change a shift"],
  ["delete", "/organisations/{organisationId}/team/shifts/{shiftId}", "tenant", "team.manage", "Delete a shift"],
  ["get", "/organisations/{organisationId}/audit-logs", "tenant", "audit.view", "Audit log (append-only), newest first"],

  ["get", "/organisations/{organisationId}/billing", "tenant", "billing.manage", "Plan & billing: the subscription, usage against limits, and the plans on offer as Zyva set them up, with server-worked totals including GST"],
  ["get", "/organisations/{organisationId}/billing/profile", "tenant", "billing.manage", "The organisation's details for GST invoices (legal name, optional GSTIN, address, state), or a suggestion from the organisation"],
  ["put", "/organisations/{organisationId}/billing/profile", "tenant", "billing.manage", "Save them; the GSTIN's check character and state code are checked. Used for invoices issued from now on (20/min)"],
  ["get", "/organisations/{organisationId}/billing/invoices", "tenant", "billing.manage", "The organisation's GST invoices and credit notes (kind), newest first; a credit note names the invoice it reduces"],
  ["get", "/organisations/{organisationId}/billing/credit-notes/{creditNoteId}", "tenant", "billing.manage", "One credit note as printed: the invoice it reduces, the reason, amounts with CGST + SGST or IGST, and how the money was returned"],
  ["get", "/organisations/{organisationId}/billing/invoices/{invoiceId}", "tenant", "billing.manage", "One invoice as printed: seller, buyer, place of supply, lines with SAC, CGST + SGST or IGST, total, payment"],
  ["post", "/organisations/{organisationId}/billing/quote", "tenant", "billing.manage", "What paying for a plan, period and extras would cost now: NEW, RENEWAL (from the end of the paid period) or CHANGE (an upgrade, charged the difference for the share of the period left); 409 CHANGE_AT_RENEWAL for anything smaller mid-period (60/min)"],
  ["post", "/organisations/{organisationId}/billing/checkout", "tenant", "billing.manage", "Start paying online (Cashfree): plan, period, extras and a mobile number; the server works out the amount from the catalogue and returns a Cashfree payment session (10/min)"],
  ["get", "/organisations/{organisationId}/billing/orders", "tenant", "billing.manage", "The organisation's payments, newest first"],
  ["get", "/organisations/{organisationId}/billing/orders/{orderId}", "tenant", "billing.manage", "A payment's status; while open, asks Cashfree first and applies it once paid"],
  ["get", "/organisations/{organisationId}/reports/summary", "tenant", "", "Report figures for a date range (≤ 400 days): sources, funnel (SQL), team, response time, appointments, follow-ups"],
  ["get", "/organisations/{organisationId}/reports/lead-scores", "tenant", "", "Scores for up to 500 open leads"],
  ["get", "/organisations/{organisationId}/reports/spend", "tenant", "", "Marketing spend per source and month"],
  ["put", "/organisations/{organisationId}/reports/spend", "tenant", "reports.spend", "Set one source's spend for one month", "source, month (YYYY-MM), amount"],
  ["post", "/organisations/{organisationId}/reports/insights", "tenant", "reports.insights", "AI insights from aggregates only (5/min per IP; AI_INSIGHTS_DAILY_LIMIT per organisation per UTC day, then 429)", "from?, to?, pipelineId?"],

  ["get", "/organisations/{organisationId}/messaging/channels", "tenant", "", "Messaging channels (credentials never returned)"],
  ["put", "/organisations/{organisationId}/messaging/channels", "tenant", "integrations.manage", "Configure a channel; credentials are encrypted at rest"],
  ["get", "/organisations/{organisationId}/messaging/templates", "tenant", "", "Message templates (?sendable=true: published WhatsApp, email and SMS only)"],
  ["post", "/organisations/{organisationId}/messaging/templates", "tenant", "campaigns.manage", "Create a template (published at once unless publish: false)"],
  ["get", "/organisations/{organisationId}/logo", "tenant", "", "The organisation's logo image (404 LOGO_NOT_FOUND; ?v=version caches for good)"],
  ["put", "/organisations/{organisationId}/logo", "tenant", "settings.manage", "Upload the logo: { image: base64 } PNG, JPEG or WebP, 512 KB, 16-4096 px; metadata removed (LOGO_INVALID, LOGO_TOO_LARGE, LOGO_DIMENSIONS)"],
  ["delete", "/organisations/{organisationId}/logo", "tenant", "settings.manage", "Remove the logo"],
  ["get", "/public/lead-capture/{key}/logo", "public", "", "Logo shown on the public enquiry form (404 when none or the form is off)"],
  ["post", "/organisations/{organisationId}/messaging/templates/preview", "tenant", "", "Fill a template for a sample or real customer; nothing is sent"],
  ["get", "/organisations/{organisationId}/messaging/templates/{templateId}", "tenant", "", "One template, with its unpublished edits (draft)"],
  ["put", "/organisations/{organisationId}/messaging/templates/{templateId}", "tenant", "campaigns.manage", "Save edits (basedOn: its revision; 409 TEMPLATE_CHANGED)"],
  ["post", "/organisations/{organisationId}/messaging/templates/{templateId}/publish", "tenant", "campaigns.manage", "Publish (basedOn; 409 TEMPLATE_PUBLISHED, TEMPLATE_IN_USE)"],
  ["post", "/organisations/{organisationId}/messaging/templates/{templateId}/discard", "tenant", "campaigns.manage", "Drop unpublished edits (basedOn)"],
  ["post", "/organisations/{organisationId}/messaging/templates/{templateId}/duplicate", "tenant", "campaigns.manage", "Copy as a new draft"],
  ["delete", "/organisations/{organisationId}/messaging/templates/{templateId}", "tenant", "campaigns.manage", "Delete (archive) a template; its name can be used again"],
  ["post", "/organisations/{organisationId}/messaging/templates/draft", "tenant", "campaigns.manage", "Draft a template with AI from company knowledge (not saved; daily limit)"],
  ["get", "/organisations/{organisationId}/messaging/starters", "tenant", "campaigns.manage", "Starter templates for the organisation's business template"],
  ["post", "/organisations/{organisationId}/messaging/starters", "tenant", "campaigns.manage", "Add starter email templates"],
  ["get", "/organisations/{organisationId}/knowledge", "tenant", "", "Company knowledge"],
  ["put", "/organisations/{organisationId}/knowledge", "tenant", "settings.manage", "Save the company tab of the draft (basedOn: the version loaded; 409 KNOWLEDGE_CHANGED if it changed)"],
  ["post", "/organisations/{organisationId}/knowledge/publish", "tenant", "settings.manage", "Publish the draft for templates and AI (basedOn: the revision loaded; 409 KNOWLEDGE_CHANGED or KNOWLEDGE_PUBLISHED)"],
  ["post", "/organisations/{organisationId}/knowledge/products", "tenant", "settings.manage", "Add a product or service to the draft (at most 30; 400 KNOWLEDGE_LIMIT)"],
  ["patch", "/organisations/{organisationId}/knowledge/products/{itemId}", "tenant", "settings.manage", "Edit a product (basedOn: its version; 409 KNOWLEDGE_CHANGED)"],
  ["delete", "/organisations/{organisationId}/knowledge/products/{itemId}", "tenant", "settings.manage", "Remove a product from the draft"],
  ["post", "/organisations/{organisationId}/knowledge/stories", "tenant", "settings.manage", "Add a customer story, testimonial or result to the draft (at most 50)"],
  ["patch", "/organisations/{organisationId}/knowledge/stories/{itemId}", "tenant", "settings.manage", "Edit a story (basedOn: its version; 409 KNOWLEDGE_CHANGED)"],
  ["delete", "/organisations/{organisationId}/knowledge/stories/{itemId}", "tenant", "settings.manage", "Remove a story from the draft"],
  ["post", "/organisations/{organisationId}/messages", "tenant", "records.write", "Send one message (consent checked; blocked messages are recorded)"],
  ["get", "/organisations/{organisationId}/campaigns", "tenant", "", "Campaigns"],
  ["post", "/organisations/{organisationId}/campaigns/preview", "tenant", "campaigns.manage", "Count matched and consent-eligible recipients", "templateId, audience"],
  ["post", "/organisations/{organisationId}/campaigns", "tenant", "campaigns.manage", "Start a campaign to eligible recipients"],

  ["get", "/organisations/{organisationId}/integrations/api-keys", "tenant", "integrations.manage", "API keys (prefix only)"],
  ["post", "/organisations/{organisationId}/integrations/api-keys", "tenant", "integrations.manage", "Create an API key; the key is shown once and stored hashed", "name, scopes"],
  ["delete", "/organisations/{organisationId}/integrations/api-keys/{keyId}", "tenant", "integrations.manage", "Revoke an API key"],
  ["get", "/organisations/{organisationId}/integrations/webhooks", "tenant", "integrations.manage", "Outbound webhook endpoints"],
  ["post", "/organisations/{organisationId}/integrations/webhooks", "tenant", "integrations.manage", "Add an endpoint (https, public addresses only); the signing secret is shown once", "url, events"],
  ["post", "/organisations/{organisationId}/integrations/webhooks/{webhookId}/test", "tenant", "integrations.manage", "Send a signed test event"],
  ["delete", "/organisations/{organisationId}/integrations/webhooks/{webhookId}", "tenant", "integrations.manage", "Remove an endpoint"],

  ["post", "/public-api/v1/leads", "apikey", "leads:write", "Create a lead (120/min per IP)"],
  ["get", "/public-api/v1/leads", "apikey", "leads:read", "List leads"],
  ["get", "/public-api/v1/customers", "apikey", "customers:read", "List customers"],
  ["get", "/public/lead-capture/{key}", "public", "", "What the public enquiry form shows: organisation name, purpose, consent wording, privacy notice link (30/min per IP)"],
  ["post", "/public/lead-capture/{key}", "public", "", "Submit the public enquiry form (8/min per IP; body ≤ 16 KB; optional unticked consent box)", "fullName, phone? | email?, city?, contactConsent?, website (honeypot)"],
  ["post", "/platform/auth/login", "public", "", "Admin console sign-in (5/min): always continues to a second factor (or its setup)", "email, password"],
  ["post", "/platform/auth/mfa/setup", "public", "", "Set up two-step verification during admin sign-in", "mfaToken"],
  ["post", "/platform/auth/mfa/enable", "public", "", "Turn two-step verification on and finish admin sign-in", "mfaToken, code"],
  ["post", "/platform/auth/mfa/verify", "public", "", "Second admin sign-in step: TOTP or recovery code", "mfaToken, code"],
  ["post", "/platform/auth/logout", "admin", "", "End the admin console session"],
  ["get", "/platform/auth/me", "admin", "", "The signed-in platform admin, their permissions, organisation scope and access end date"],
  ["get", "/platform/auth/invitation", "public", "", "What an admin team invitation offers (query: token)"],
  ["post", "/platform/auth/invitation/accept", "public", "", "Accept an admin team invitation (5/min): existing accounts give their password; new accounts are created verified", "token, password, fullName"],
  ["get", "/platform/dashboard", "admin", "", "Platform totals"],
  ["get", "/platform/health", "admin", "system.view", "Database, security checks and background jobs"],
  ["get", "/platform/tenants", "admin", "tenants.view", "Organisations (search; status, plan, industry, support owner and created-date filters; sort; cursor)"],
  ["get", "/platform/tenants/filters", "admin", "tenants.view", "Values for the organisation list filters: plans, industries, support owners"],
  ["get", "/platform/tenants/export", "admin", "exports.run", "The filtered organisation list as CSV, at most 5,000 rows; also needs tenants.view (10/min)"],
  ["post", "/platform/tenants/bulk", "admin", "tenants.manage", "Suspend, reactivate or assign a support owner for up to 50 organisations, with a reason (10/min)"],
  ["get", "/platform/tenants/{id}/subscription", "admin", "tenants.view", "The organisation's subscription (live or latest), items, change history, and the active plans and extras that can be used"],
  ["post", "/platform/tenants/{id}/subscription", "admin", "tenants.manage", "Start a 30-day trial or a complimentary subscription to an active plan, with extras and a reason (20/min)"],
  ["post", "/platform/tenants/{id}/subscription/cancel", "admin", "tenants.manage", "Cancel the live subscription now, or at the end of its period, with a reason"],
  ["get", "/platform/billing/seller", "admin", "settings.manage", "Zyva's details as supplier on GST invoices, whether they are complete, and the GST state codes"],
  ["put", "/platform/billing/seller", "admin", "settings.manage", "Save them (GSTIN, address, state, SAC, invoice number prefix), based on the version read; 409 if changed meanwhile. No payment is taken while they are incomplete"],
  ["get", "/platform/tenants/{id}/invoices/{invoiceId}", "admin", "tenants.view", "One of the organisation's invoices, as printed"],
  ["post", "/platform/tenants/{id}/invoices/issue", "admin", "payments.record", "Issue invoices, dated today, for applied payments that have none (made before the seller's details were set)"],
  ["post", "/platform/tenants/{id}/payments/{orderId}/refunds", "admin", "payments.refund", "Refund all or part of a paid payment: amount with GST (at most what is left; 400 REFUND_TOO_LARGE), reason, endSubscription, and for recorded payments the bank reference of the money paid back. Online payments go to Cashfree (outcome pending, succeeded or refused); the credit note is issued, and the plan ended if chosen, when the money is returned. 409 NOT_REFUNDABLE unless paid (10/min)"],
  ["post", "/platform/tenants/{id}/refunds/{refundId}/check", "admin", "payments.refund", "Read a pending Cashfree refund back from Cashfree now (20/min)"],
  ["get", "/platform/tenants/{id}/credit-notes/{creditNoteId}", "admin", "tenants.view", "One of the organisation's credit notes, as printed"],
  ["post", "/platform/tenants/{id}/subscription/payments", "admin", "payments.record", "Record a bank transfer or cheque: plan, period, extras, the amount received (must equal the catalogue total with GST), reference (unique per organisation) and date; starts or renews a paid plan; 409 for a complimentary plan or a renewal already waiting"],
  ["post", "/platform/tenants/{id}/subscription/items", "admin", "tenants.manage", "Add a module, bundle or add-on to the live subscription"],
  ["post", "/platform/tenants/{id}/subscription/items/{subscriptionItemId}/remove", "admin", "tenants.manage", "Remove an extra from the live subscription"],
  ["get", "/platform/storefront", "admin", "plans.manage", "The customer subscription page as set up (items, texts, billing options, payment switch), what customers would see, items hidden and why, and whether Cashfree keys are set up for each mode"],
  ["put", "/platform/storefront", "admin", "plans.manage", "Save the customer subscription page; needs the updatedAt it was based on (409 if someone else saved meanwhile)"],
  ["get", "/platform/entitlements/registry", "admin", "tenants.view", "The entitlement registry: every feature, capacity and allowance key, its type and whether it is enforced"],
  ["post", "/platform/tenants/{id}/limit-overrides", "admin", "tenants.manage", "Grant extra capacity on an enforced limit, with a reason and an optional end date (20/min)"],
  ["post", "/platform/tenants/{id}/limit-overrides/{overrideId}/revoke", "admin", "tenants.manage", "Revoke a limit override now, with a reason (the row is kept)"],
  ["get", "/platform/tenants/{id}/timeline", "admin", "tenants.view", "Support timeline: admin actions and internal notes, newest first (cursor: before)"],
  ["post", "/platform/tenants/{id}/notes", "admin", "tenants.view", "Add an internal note (never shown to the organisation)"],
  ["patch", "/platform/tenants/{id}/notes/{noteId}", "admin", "tenants.view", "Pin or unpin a note (its author, or an admin with tenants.manage)"],
  ["delete", "/platform/tenants/{id}/notes/{noteId}", "admin", "tenants.view", "Delete a note (its author or a super admin)"],
  ["get", "/platform/tenants/{id}", "admin", "tenants.view", "One organisation: members, usage, entitlements with their sources, limit overrides, modules, status history, notes, access history, recent activity"],
  ["post", "/platform/tenants", "admin", "tenants.manage", "Create an organisation and its owner"],
  ["patch", "/platform/tenants/{id}", "admin", "tenants.manage", "Suspend or reactivate (reason required), change plan, support owner or feature switches"],
  ["post", "/platform/tenants/{id}/access", "admin", "tenants.enter", "Switch into an organisation for a limited time, with a recorded reason (10/min)"],
  ["post", "/platform/tenants/{id}/access/{grantId}/end", "admin", "tenants.enter", "End an access grant"],
  ["get", "/platform/users", "admin", "users.view", "Users (search, cursor)"],
  ["get", "/platform/users/{id}", "admin", "users.view", "One user: organisations, sign-ins, sessions"],
  ["post", "/platform/users/{id}/{action}", "admin", "users.manage", "suspend, restore, delete, sign-out or password-reset a user"],
  ["get", "/platform/admins", "admin", "admins.manage", "Platform admins, pending invitations and roles"],
  ["post", "/platform/admins", "admin", "admins.manage", "Add an existing verified account as a platform admin (at most the actor's own permissions)"],
  ["patch", "/platform/admins/{id}", "admin", "admins.manage", "Change a platform admin's role, organisation scope, end date or status (never your own)"],
  ["delete", "/platform/admins/{id}", "admin", "admins.manage", "Remove a platform admin (one super admin always remains)"],
  ["post", "/platform/admin-invitations", "admin", "admins.manage", "Invite someone on the admin domain to the admin team by email (replaces an earlier invitation)"],
  ["delete", "/platform/admin-invitations/{id}", "admin", "admins.manage", "Withdraw a pending admin team invitation"],
  ["post", "/platform/roles", "admin", "super", "Create a platform role"],
  ["patch", "/platform/roles/{id}", "admin", "super", "Change a platform role"],
  ["delete", "/platform/roles/{id}", "admin", "super", "Delete a platform role nobody holds"],
  ["get", "/platform/settings", "admin", "tenants.view", "Feature defaults, sign-up switch and plans"],
  ["patch", "/platform/settings", "admin", "settings.manage", "Change feature defaults or the sign-up switch"],
  ["get", "/platform/catalogue/items", "admin", "plans.manage", "Catalogue items (plans, modules, bundles, add-ons) with current prices; filter by kind"],
  ["get", "/platform/catalogue/items/{id}", "admin", "plans.manage", "One catalogue item: versions with their problems, price history, module options"],
  ["post", "/platform/catalogue/items", "admin", "plans.manage", "Create a catalogue item with a first draft version"],
  ["patch", "/platform/catalogue/items/{id}", "admin", "plans.manage", "Rename, reorder, activate or archive an item (activating needs a published version and a current price, and no placeholder flag)"],
  ["post", "/platform/catalogue/items/{id}/versions", "admin", "plans.manage", "New draft version, copied from the published one"],
  ["put", "/platform/catalogue/items/{id}/versions/{versionId}", "admin", "plans.manage", "Save a draft's contents: modules, features and limits"],
  ["post", "/platform/catalogue/items/{id}/versions/{versionId}/publish", "admin", "plans.manage", "Publish a draft (frozen afterwards); retires the version it replaces"],
  ["post", "/platform/catalogue/items/{id}/prices", "admin", "plans.manage", "Add a price (ends the open price for the same interval when it starts)"],
  ["delete", "/platform/catalogue/items/{id}/prices/{priceId}", "admin", "plans.manage", "Remove a price that has not started yet"],
  ["get", "/platform/catalogue/discounts", "admin", "plans.manage", "Discounts and coupons"],
  ["post", "/platform/catalogue/discounts", "admin", "plans.manage", "Create a discount"],
  ["patch", "/platform/catalogue/discounts/{id}", "admin", "plans.manage", "Rename, activate, archive, or change a discount's end or redemption limit"],
  ["post", "/platform/plans", "admin", "plans.manage", "Create a plan"],
  ["patch", "/platform/plans/{id}", "admin", "plans.manage", "Change a plan"],
  ["get", "/platform/catalog", "admin", "templates.manage", "Industries and business types, sizes, modules and templates with their versions and usage"],
  ["put", "/platform/catalog/industries/{key}", "admin", "templates.manage", "Create or change an industry", "name, description, icon, position, active"],
  ["put", "/platform/catalog/categories/{key}", "admin", "templates.manage", "Create or change a business type and the template it uses", "industryKey, name, description, icon, position, active, templateKey (null: default template)"],
  ["patch", "/platform/catalog/sizes/{size}", "admin", "templates.manage", "Change a business size (ranges must stay contiguous)", "label, description, minEmployees, maxEmployees, recommendations"],
  ["patch", "/platform/catalog/modules/{key}", "admin", "templates.manage", "Change a module's name, description, availability, plans or order", "name, description, availability, planCodes, position"],
  ["post", "/platform/templates", "admin", "templates.manage", "Create a template with a first draft copied from a published template", "key, name, description, industryKey, basedOn"],
  ["patch", "/platform/templates/{key}", "admin", "templates.manage", "Rename, switch off, or make the default template", "name, description, industryKey, active, isDefault"],
  ["post", "/platform/templates/{key}/versions", "admin", "templates.manage", "Create a draft version copied from another version", "fromVersion, notes"],
  ["get", "/platform/templates/{key}/versions/{version}", "admin", "templates.manage", "One version with its definition and any problems"],
  ["put", "/platform/templates/{key}/versions/{version}", "admin", "templates.manage", "Save a draft's definition", "definition, notes"],
  ["delete", "/platform/templates/{key}/versions/{version}", "admin", "templates.manage", "Delete a draft"],
  ["post", "/platform/templates/{key}/versions/{version}/preview", "admin", "templates.manage", "What onboarding would recommend from this version for a size", "employeeCount, locationCount, sizeOverride"],
  ["post", "/platform/templates/{key}/versions/{version}/publish", "admin", "templates.manage", "Publish a draft; the published version it replaces is retired. Existing organisations are not changed"],
  ["get", "/platform/audit", "admin", "audit.view", "Platform audit log (append-only)"],
  ["get", "/platform/logins", "admin", "audit.view", "Sign-in history, workspace and admin console"],
  ["get", "/webhooks/meta/whatsapp", "meta", "", "Meta subscription verification (hub.verify_token)"],
  ["post", "/webhooks/cashfree", "cashfree", "", "Cashfree payment and refund webhooks (REFUND_STATUS_WEBHOOK); x-webhook-signature and x-webhook-timestamp required; recorded once; a payment or refund is applied only after it is read back from Cashfree's API"],
  ["post", "/webhooks/meta/whatsapp", "meta", "", "Delivery statuses and STOP replies; X-Hub-Signature-256 required; each event applied once, atomically"],
];

const security = { public: "[]", session: "\n        - session: []", tenant: "\n        - session: []", apikey: "\n        - apiKey: []", meta: "\n        - metaSignature: []", cashfree: "\n        - cashfreeSignature: []", admin: "\n        - adminSession: []" };
const q = (s) => JSON.stringify(s);
const paths = new Map();
for (const [method, path, auth, perm, summary, body] of R) {
  if (!paths.has(path)) paths.set(path, []);
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  let op = `    ${method}:\n      summary: ${q(summary)}\n      tags: [${q(path.split("/")[1] === "organisations" ? (path.split("/")[3] ?? "organisation") : path.split("/")[1])}]\n`;
  op += `      security: ${auth === "public" ? "[]" : security[auth]}\n`;
  const notes = [];
  if (auth === "tenant") notes.push(`Requires an active membership.${perm === "owner" ? " Owner only." : perm ? ` Permission: \`${perm}\`.` : method === "get" ? "" : " Read-only roles are refused."}`);
  if (auth === "apikey") notes.push(`API key scope: \`${perm}\`.`);
  if (auth === "admin") notes.push(`Admin console session (two-step verification, IP allow-list).${perm === "super" ? " Super admins only." : perm ? ` Platform permission: \`${perm}\`.` : ""}`);
  if (body) notes.push(`Body (JSON): ${body}.`);
  if (notes.length) op += `      description: ${q(notes.join(" "))}\n`;
  if (params.length) op += `      parameters:\n${params.map((p) => `        - { name: ${p}, in: path, required: true, schema: { type: string } }`).join("\n")}\n`;
  if (body) op += `      requestBody:\n        required: true\n        content:\n          application/json:\n            schema: { type: object }\n`;
  op += `      responses:\n        "2XX": { description: OK }\n        "4XX": { $ref: "#/components/responses/Error" }\n`;
  paths.get(path).push(op);
}
const yaml = `# Generated by scripts/generate-openapi.cjs; do not edit by hand (apps/api/test/openapi.test.ts fails when a
# route is missing here). Request and response bodies are summarised in each description; the zod
# schemas in apps/api/src are the authority on fields and limits.
openapi: 3.1.0
info:
  title: Zyva Connect API
  version: 0.2.0
  description: |
    All paths are under /api/v1. Browser clients authenticate with the httpOnly \`zyva_session\` cookie
    (SameSite=Lax; cross-site Origins are refused). Every route is rate limited per client IP
    (RATE_LIMIT_PER_MINUTE, default 600/min) with lower limits where noted. Errors are JSON
    \`{ statusCode, message }\`; validation errors add \`issues\`. Tenant isolation is enforced by
    PostgreSQL row-level security in addition to the membership check.
servers:
  - url: /api/v1
components:
  securitySchemes:
    session: { type: apiKey, in: cookie, name: zyva_session }
    adminSession: { type: apiKey, in: cookie, name: zyva_admin_session, description: "Admin console only; sent to /api/v1/platform" }
    apiKey: { type: http, scheme: bearer, bearerFormat: "zk_<prefix>_<secret>" }
    metaSignature: { type: apiKey, in: header, name: X-Hub-Signature-256, description: "sha256=HMAC-SHA256(META_APP_SECRET, raw body)" }
    cashfreeSignature: { type: apiKey, in: header, name: x-webhook-signature, description: "base64(HMAC-SHA256(Cashfree secret key, x-webhook-timestamp + raw body))" }
  responses:
    Error:
      description: Error (400 validation, 401 not signed in, 403 not allowed, 404 not found, 409 conflict, 413 too large, 429 rate limited or locked)
      content:
        application/json:
          schema:
            type: object
            properties:
              statusCode: { type: integer }
              message: { oneOf: [{ type: string }, { type: array, items: { type: string } }] }
paths:
${[...paths.entries()].map(([p, ops]) => `  ${p}:\n${ops.join("")}`).join("")}`;
fs.writeFileSync(out, yaml);
console.log(`wrote ${R.length} operations on ${paths.size} paths`);
