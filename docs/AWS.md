# AWS Deployment Architecture and Cost Model

> **Superseded for the first customer by [TERRAFORM.md](TERRAFORM.md)**, which is what is built:
> ECS on one EC2 host (not Fargate), single-AZ RDS, no NAT gateway, an ALB, and a cost estimate of
> about USD 105-120 a month. This page is the earlier planning model, kept for the multi-tenant
> SaaS direction.

## Proposed pilot topology

- Region: ap-south-1 (Mumbai), subject to legal/vendor review and recovery requirements.
- Route 53 + ACM + CloudFront for static assets; AWS WAF at public edge.
- ECS Fargate services for web, API, and worker; private subnets, ALB in public subnets.
- RDS PostgreSQL Multi-AZ for production; smaller single-AZ instance for non-production; encrypted storage and PITR.
- SQS standard queues plus DLQ for imports, notifications, and provider events.
- S3 private buckets for temporary exports and approved attachments, KMS encryption and lifecycle expiry.
- Secrets Manager, KMS, CloudWatch logs/metrics/alarms, ECR, and AWS Backup.
- Terraform with distinct environments and CI role via OIDC; no long-lived CI access keys.

## Monthly infrastructure planning range (INR, excluding tax)

These are planning estimates, not a live AWS quote. For a 5–10-organisation pilot, budget roughly **₹25,000–₹75,000/month** for production AWS resources and **₹10,000–₹35,000/month** for staging/dev if kept running. Costs vary materially with Multi-AZ database size, NAT gateway traffic, logs, outbound bandwidth, backups, and support. A lean single-AZ pilot can cost less but has weaker availability and recovery. Obtain a region-specific AWS calculator estimate before launch; the AWS public pricing model is usage-based and prices can change.

| Cost driver | Main variable |
|---|---|
| ECS Fargate | task vCPU/memory and uptime |
| RDS PostgreSQL | instance class, Multi-AZ, storage, backups, I/O |
| NAT / data transfer | outbound bytes and number of NAT gateways; can dominate small stacks |
| S3 / CloudFront | storage, requests, egress |
| Logs / monitoring | ingestion volume and retention |
| SQS / KMS / secrets | request volume and key/secret count; usually smaller at pilot scale |

Provider message fees, SMS, email, Razorpay/payment fees, Meta charges, support, engineering labor, and taxes are excluded. Meter third-party communications separately per tenant. The supplied product prices (₹999/₹2,499/₹4,999) are hypotheses; validate gross margin against AWS, support, and messaging pass-through before launch.

## Environments and release

Local Docker Compose → isolated staging → production. CI runs lint/type/build and required security/tenant checks, publishes immutable images, applies reviewed migrations, deploys staging, then production with rollback capability. Production database migration is a separate controlled job. Secrets are environment-specific. Backups are monitored and restoration is practiced. Configure budgets and anomaly alerts from the first AWS account day.

## Recovery targets to validate

Initial proposal: database RPO ≤ 15 minutes with PITR, RTO ≤ 4 hours; application redeploy target ≤ 1 hour. These need a tabletop/restore rehearsal and are not achieved by configuration alone. Keep a written regional recovery strategy; cross-region copies require a separate data-location assessment.
