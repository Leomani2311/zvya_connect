# ZyvaConnect — Claude Code Instructions

## Product context
ZyvaConnect is a multi-tenant, multi-branch CRM and business growth platform. It must support businesses across industries. Do not hard-code healthcare assumptions into shared capabilities.

## Non-negotiable rules
1. Inspect the existing repository, runtime, database, APIs, authentication and deployment before changing code.
2. Preserve working functionality; prefer small, reversible changes over rewrites.
3. Treat tenant and branch isolation as security boundaries. Scope and test every tenant-owned operation.
4. Separate organisation subscription entitlements from user permissions and resource ownership.
5. Enforce entitlements and permissions on the server. Frontend hiding is not security.
6. Use migrations for schema changes. Never make untracked production schema/data changes.
7. Verify frameworks, versions, APIs and environment variables; never invent repository facts.
8. Never expose secrets, tokens, credentials or customer data in logs, tests or responses.
9. Add positive and negative tests for every behaviour change, including denied access and limit boundaries.
10. Keep API errors stable and machine-readable; preserve contracts unless approved.
11. Document assumptions, decisions, migration risks, rollback and operational impact.
12. Do not commit, deploy, or run destructive operations without authorisation.

## Entitlement principles
- Entitlement: what an organisation has access to and its allowance.
- User authorisation: what an authenticated user may do.
- Resource scope: whether a resource belongs to the active organisation/branch.
- All applicable checks must pass.
- Resolve entitlements centrally; avoid scattered plan-name checks and duplicated hard-coded limits.
- Use stable feature keys and typed values, not display labels.
- Do not implement commercial plan mapping or plan restrictions until the feature catalogue and entitlement foundation are approved and tested.

## Required workflow before coding
1. Read this file and relevant skill instructions.
2. Inspect and report the actual stack and repository structure.
3. Inventory modules, routes, database, auth/tenant model, tests and deployment.
4. Map existing capabilities to the master feature catalogue.
5. List risks and unknowns; do not guess.
6. Propose phases, acceptance criteria and rollback.
7. Wait for approval before high-impact changes.

## Implementation order
0. Repository discovery and baseline tests.
1. Master module and feature registry.
2. Central entitlement resolution service.
3. Super Admin feature management.
4. Backend feature/capacity enforcement foundation.
5. Customer-facing locked/limit UX.
6. Usage metering and audit logs.
7. Subscription plan mapping, only after explicit approval.

## Definition of done
Acceptance criteria met; relevant unit/integration/API/security/regression tests pass; tenant isolation verified; migrations reversible or recovery documented; UI handles allowed/denied/loading/unavailable/limit states; documentation updated; no unrelated refactor or unapproved plan restriction.
