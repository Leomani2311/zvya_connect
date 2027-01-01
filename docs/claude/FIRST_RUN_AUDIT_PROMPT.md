# First-run audit prompt

Read the root `CLAUDE.md` and relevant skills. Perform a READ-ONLY discovery audit of the existing ZyvaConnect repository. Do not edit files, install dependencies, run migrations, change configuration, access production systems or create commits.

1. Identify actual languages, frameworks, versions, package manager and repository layout, with file-path evidence.
2. Map frontend apps, backend services, API routes, workers, shared packages and integrations.
3. Trace login/session authentication, organisation selection, branch context, membership, roles and permission enforcement.
4. Inventory database schema/models, migrations, tenant/branch relationships and important indexes.
5. Map existing capabilities to these modules: Dashboard & Analytics; CRM Management; Sales Pipeline; Lead Generation & Prospecting; Marketing & Campaigns; Communication & Inbox; Calling & Telephony; Workflow Automation; AI Workforce; Tasks & Activities; Customer Support; Products & Services; Billing & Payments; Team & Organization; Administration & Integrations.
6. Classify each as Implemented, Partial, Missing, Duplicate or Unclear. Give evidence; do not guess.
7. Identify tests and safe baseline commands, CI/CD, deployment, logging and monitoring.
8. Review security risks, especially tenant/branch isolation, IDOR, RBAC and server-side enforcement.
9. Identify existing components to reuse rather than rewrite.
10. Propose phases: (0) discovery/baseline, (1) feature registry, (2) entitlement resolver, (3) Super Admin management, (4) backend enforcement foundation, (5) customer locked/limit UX, (6) usage metering/audit, (7) plan mapping only after explicit approval.

Output: executive summary; verified stack/repository map; auth/tenant/branch architecture; database/API inventory; feature gap matrix; security risks with evidence; reusable components; recommended architecture clearly labelled as recommendation; phased plan with acceptance criteria and rollback; product-owner questions.

Clearly separate verified facts, assumptions and recommendations. Do not start implementation. End with the five most important decisions needed from the product owner.
