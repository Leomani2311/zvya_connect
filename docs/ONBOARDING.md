# Template-first onboarding

New organisations are set up from a **business template**. The owner picks an industry, a business
category and a size. A template then recommends modules, workflows, AI agent presets, roles and
settings. Nothing is created until the owner confirms the summary.

Organisations that existed before templates keep working exactly as before. They have no template
profile, every feature they had stays on, and nobody is sent through onboarding again.

## Status

| Phase | What | State |
|---|---|---|
| 1 | Data model, catalogue, clinic and default templates, template engine, onboarding and provisioning API, module switching, workflow approval, tests | **Done** |
| 2 | Wizard screens (mobile-first, autosave, resume), sign-up without an organisation, redirect to onboarding, "create another organisation", dashboard and navigation driven by enabled modules | **Done** |
| 3 | Template administration in the admin console: industries, categories, sizes, modules, template versions (draft, preview, publish, retire) | **Done** |
| 4 | Remaining documentation, deployment runbook updates | Next |

## The flow

1. **Sign up** (`/register`) creates the account only. It needs a name, an email and a password.
   An `organisationName` sent by an older client is accepted and ignored.
2. **Verify the email, then sign in.** If the person belongs to no organisation, sign-in goes to
   `/onboarding`. The app shell does the same for any signed-in page.
3. **Onboarding** (`/onboarding`) has eight steps: industry → business type → size → template →
   modules → workflows and AI agents (optional, can be skipped) → details → review.
   - Each answer is saved about half a second after it changes, against the signed-in user.
     `/auth/me` and the sign-in response report the onboarding in progress, so leaving and coming
     back resumes at the same step.
   - Picking a module also switches on the modules it needs. Switching one off also switches off
     the modules that depend on it. The page says which modules followed.
   - Modules that aren't built yet can be chosen and are recorded as requested.
4. **Confirm.** The organisation is created only after the person ticks the confirmation on the
   review step.
5. **Activation screen.** Shows what was set up, the workflows waiting for approval, and links to
   invite the team and add the first enquiry.

**Additional organisations.** These can be started from the workspace switcher ("New
organisation…"), the profile menu, or Organisation settings. All of them open the same wizard.
Switching organisations doesn't need another sign-in.

**Modules in the app.**
- The navigation and dashboard shortcuts hide Appointments, Campaigns, Reports, Automation,
  Messaging and Integrations while their module is off. The server refuses those routes too.
- Manage → Modules (`/settings/modules`) is where people with `settings.manage` switch modules,
  request modules that aren't built yet, and approve or set aside workflow presets. Everyone else
  sees the same page, read-only.
- Organisations created before templates see every module as on, with a note.

## How the existing system was reused

| Need | Existing piece reused |
|---|---|
| Module on or off, enforced on the server | Feature switches (`core/features.ts`, `TenantGuard`, `@RequireFeature`). A module lists the switches it governs (`PlatformModule.featureKeys`). |
| Recommended workflows | Automation rules, created **switched off** and waiting for approval. |
| Role presets | Custom roles (`Role`), built from the existing permission keys. |
| Pipeline and lead sources | `createOrganisationDefaults`, which now accepts the template's stages and sources. |
| Audit | `AuditService`, in the provisioning transaction. |
| Tenant isolation | Row-level security policies on every new tenant table, and the startup self-check. |
| Template administration | The platform admin console and its permissions (phase 3). |

## Data model

The migration is `20261231073024_business_templates`. It is additive: it only creates types,
tables, indexes, policies, one trigger and data.

**Global catalogue.** Anyone may read these tables. Only the system context writes them (platform
admins), the same as `Plan` and `PlatformSetting`.

| Table | Purpose |
|---|---|
| `Industry` | A sector, such as Healthcare. |
| `BusinessCategory` | A kind of business within an industry. Can point to its own template; otherwise the default template is used. |
| `BusinessSizeProfile` | The five sizes, their employee ranges, and what each size suggests (automation level, AI agent capacity, dashboard, integrations). Has no prices. |
| `PlatformModule` | The 15 modules: dependencies, availability (`AVAILABLE`, `COMING_SOON`, `RETIRED`), the feature switches each governs, compatible plans, default configuration and permissions. `core` modules are always on. |
| `BusinessTemplate` | A reusable configuration. At most one is the default. |
| `BusinessTemplateVersion` | One version of a template. `definition` is checked against `TemplateDefinition`. There is at most one `PUBLISHED` version per template. Published and retired versions are frozen by the trigger `zyva_template_version_frozen`. |

**Per organisation.** These tables are tenant-owned and protected by row-level security.

| Table | Purpose |
|---|---|
| `OrganisationProfile` | The template and version used, industry, category, size (and whether it was overridden), employee and location counts, and business contact details. It also keeps a **copy of the resolved configuration** at creation time. Template changes never touch it. |
| `OrganisationModule` | Each module's state: `ENABLED`, `DISABLED`, or `REQUESTED` (the owner wants a module that isn't built yet). |
| `OrganisationWorkflow` | Workflow and AI agent presets. Automation presets point to their automation rule, linked by organisation and id, so a preset can't reference another organisation's rule. |

**Per user.** `OnboardingSession` stores a user's saved answers and step. A partial unique index
allows only one session in progress per user. Its row-level security policy limits it to its
owner. When completed, it records the single organisation it created.

The brief proposed separate `template_modules`, `template_workflows`, `template_ai_agents` and
`template_roles` tables. They are fields of the version's checked `definition` instead. A version
is then one immutable unit, which is what lets organisations point at it safely and keep an
accurate snapshot.

## Modules

| Module | Core | Feature switches it governs | Availability |
|---|---|---|---|
| Customer Management, Lead Management, Sales Pipeline, Follow-up Automation, Task Management, Team Management | yes | none | available |
| Customer Communication | | `messaging` | available |
| Appointment Management | | `appointments` | available |
| Marketing Automation (needs Communication) | | `campaigns` | available |
| Reporting and Analytics | | `reports` (new), `aiInsights` | available |
| Workflow Automation | | `automation` | available |
| Integration Management | | `openApi` | available |
| Payment Management, Customer Support, AI Agents | | none | **coming soon** |

Modules that aren't built yet can be chosen during onboarding, but they are only recorded as
`REQUESTED`. They are never shown as working.

A feature is on for a templated organisation when all of these hold:

1. The platform default allows it.
2. The organisation's own switches allow it.
3. At least one module that governs it is enabled.

`organisationFeatures()` computes this for `TenantGuard`, the API-key guard, the public enquiry
form and the automation engine.

Automation rules no longer run while the `automation` feature is off. That applies both to the
platform switch and to the Workflow Automation module. Before this change, rules that were
already active kept running even when the switch was off.

## Template engine

The engine is in `apps/api/src/modules/onboarding/`.

- **`template-definition.ts`** is the schema of a version. It covers:
  - required, recommended and optional modules
  - size rules
  - workflow presets: automation triggers and actions that never name people; stages are named by key
  - AI agent presets: capabilities, forbidden actions and approval
  - role presets: permission keys and the sizes they apply to
  - dashboard widgets, integrations and settings: country, currency, time zone, stages, lead sources and record notice

  `checkAgainstCatalogue()` checks a definition's module references, and confirms that core
  modules are required.
- **`recommend.ts`** is pure, with no database access:
  - `sizeForEmployees()`
  - `recommend()`: applies size rules, AI capacity, and role and integration filtering
  - `checkSelection()`: checks dependencies, and splits the selection into enabled, requested and disabled
  - `featuresOffByModules()`
- **AI agent boundaries:** every agent preset gets `AI_ALWAYS_FORBIDDEN` added, which includes
  clinical advice, diagnosis, prescribing and sending without approval. An agent that drafts or
  suggests anything must require approval. AI agents aren't built, so their presets are stored as
  `UNAVAILABLE` and cannot be approved.

**Templates shipped**

- **`healthcare_clinic`** (Clinic) is fully configured. It includes clinic stages (New enquiry →
  Appointment booked → Visited), three workflow presets, three AI agent presets, and Front desk,
  Tele-caller and Clinic manager roles.
- **`general_business`** is the default for every other category.

Both are defined in `packages/database/catalog/initial-catalog.json`.
`packages/database/scripts/catalog-sql.mjs` regenerates the migration's INSERT statements from it.

## API

`docs/openapi.yaml` lists every route.

| Route | Who | What |
|---|---|---|
| `GET /onboarding/catalog` | signed in | Industries, categories (with the template each uses), sizes, modules, steps |
| `GET/PUT/DELETE /onboarding/session` | signed in | Resume, autosave (any subset of answers, checked as far as it goes), discard |
| `POST /onboarding/recommendation` | signed in | The resolved recommendation for a category and size |
| `POST /onboarding/complete` | signed in | Creates the organisation from the saved session. Needs `confirmed: true` |
| `GET /organisations/:id/workspace` | member | Profile, modules with state, presets |
| `PATCH /organisations/:id/workspace/modules/:key` | `settings.manage` | Switch a module. Dependencies are checked both ways; core modules can't be switched off |
| `POST /organisations/:id/workspace/workflows/:id/approve` and `/dismiss` | `settings.manage` | Start or set aside a workflow preset |

Platform admins who have switched into an organisation can't use the onboarding routes.

## Provisioning

`POST /onboarding/complete` runs these checks first:

1. The answers are complete.
2. Sign-ups are open. The same `registration.open` switch also closes self-service organisations.
3. The person owns fewer than `ONBOARDING_MAX_OWNED_ORGANISATIONS` organisations (default 10).
4. A published template exists for the category.
5. The module selection is valid.

Then a single transaction does all of the following:

1. Claims the session (`IN_PROGRESS` → `COMPLETED`, with a pre-generated organisation id).
2. Creates the organisation, the owner's membership and the main branch.
3. Creates the pipeline, stages and lead sources from the template.
4. Creates the profile and its configuration copy.
5. Creates the module rows.
6. Creates the custom roles.
7. Creates the workflow rules (inactive) and their presets.
8. Creates the AI agent presets.
9. Writes the audit entry.

If any step fails, the whole transaction rolls back, the session stays in progress, and the request
can be retried. A repeated or concurrent request waits on the session row and then gets back the
organisation the first request created, marked `alreadyCreated`. One session can never create two
organisations. The tests cover concurrent requests and a failure after every write.

## Template administration

The admin console page is **Business templates** (`/platform/templates`). It's linked from the
platform overview and needs the platform permission `templates.manage`. Super admins have it.
Give it to other admins through an admin role. Every change is written to the platform audit
log (`platform.template_*`, `platform.industry_*`, `platform.category_*`, `platform.size_updated`,
`platform.module_updated`).

| Tab | What admins can do |
|---|---|
| Templates | Create a template from a published one. Make one the default. Switch a template off, which sends its business types back to the default template. Open any version. |
| Version editor | Edit a draft's definition (JSON). Problems are checked on save and listed. A live preview shows what onboarding would recommend for a team size. Publish or delete a draft. Published and retired versions are read-only. |
| Business types | Add industries and business types. Rename them, hide or show them in onboarding, and choose each type's template. |
| Sizes | Change labels, ranges, automation level and AI capacity. Ranges must start at 1 and follow on without gaps, and the largest has no upper limit. |
| Modules | Mark a module available (once built), coming soon, or retired, and see how many organisations use it. Core modules stay available. A module other modules need can't be retired. |

**Rules**

- Only drafts can change. Publishing first checks the draft against the current module catalogue,
  then retires the version it replaces, all in one transaction.
- Publishing affects new organisations only. Organisations created from an older version keep
  their link to that version and their own copy of the configuration. The test
  `platform-templates.test.ts` checks this.
- Some things are part of the code and change only through a migration: module dependencies,
  core status, and the feature switches a module controls. A module that becomes available still
  needs its screens and routes released.
- The default template can't be switched off. Only an active template with a published version
  can become the default, or be chosen for a business type.

## Tests

`apps/api/test/onboarding.test.ts` has 24 tests covering:
- the seeded templates
- size bands and overrides
- recommendations by size
- dependency checks
- the strictness of template definitions
- frozen versions
- the catalogue
- autosave and resume, including other users' sessions being hidden
- provisioning contents
- idempotency and races
- rollback and retry
- validation
- closed sign-ups
- the default template
- module gating on the server
- workflow approval, and rules stopping when the module is off
- permissions
- cross-organisation access
- legacy organisations

`rls-hardening.test.ts` now also fills and checks the three new tenant tables.
`platform-templates.test.ts` (6 tests) covers:
- the `templates.manage` permission
- the draft → check → preview → publish lifecycle and frozen versions
- that publishing a new version reaches new organisations only
- the default template rules
- business size ranges
- module rules
- audit entries

`tenant-isolation.test.ts` covers the new sign-up flow: no organisation after sign-up, onboarding
reported by `/auth/me`, and the organisation created by onboarding with its defaults.

## Deployment

1. **Database first.** `prisma migrate deploy` runs as the owner role in the migrate task. The
   migration loads the catalogue in the system context. With role separation on, it switches to
   `zyva_system`, which the owner role is a member of.
2. **Then the API and worker.** An older API ignores the new tables, so the order is safe. At
   startup the API's security self-check now also covers the catalogue and onboarding tables.
3. **No backfill.** Existing organisations have no profile and are unaffected.

## Rollback

1. Deploy the previous API build. It doesn't read the new tables.
2. As the owner role, run
   `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20261231073024_business_templates.sql`.

The rollback script:
- drops the new tables, types and trigger
- restores the previous security self-check
- removes the migration record

Organisations, members, pipelines, roles and automation rules created through onboarding remain
and keep working. Without their profile they behave like organisations created before templates.
Take a snapshot first if the catalogue, profiles or onboarding sessions matter.

The rollback has been tested locally three ways: fresh migrate, then rollback, then migrate again.
