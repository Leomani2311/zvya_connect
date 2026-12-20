# AWS infrastructure (Terraform)

Everything in AWS for one customer is in `infra/terraform`. One environment folder per customer,
built from shared modules. Region `ap-south-1` (Mumbai); CloudFront's certificate in `us-east-1`.

```
infra/terraform/
  bootstrap/            state bucket, run once per AWS account (local state)
  envs/pilot/           the first customer: wires the modules, holds the backend settings
  modules/
    network/            VPC, 2 public + 2 private subnets, S3 gateway endpoint, no NAT gateway
    ingress/            ALB, ACM certificate, api.<domain> record, WAF
    compute/            ECS cluster, EC2 host (ASG + capacity provider), IAM, task definitions, services
    database/           RDS PostgreSQL, parameter group, security group
    queues/             SQS job queue + DLQ
    secrets/            Secrets Manager entries (no values)
    web/                web bucket, CloudFront, function, header policies, app.<domain> records
    email/              SES domain, DKIM, MAIL FROM, DMARC, configuration set, suppression, SNS events
    private-bucket/     private, encrypted, versioned, TLS-only S3 bucket (web, attachments)
    ecr/                api and migrate repositories, immutable tags, lifecycle
    github-oidc/        GitHub OIDC provider, deploy / terraform-plan / terraform-apply roles
```

A second customer is a copy of `envs/pilot` with its own `customer`, domain, account (recommended)
and state key. The modules do not change.

## Architecture

```
            app.<domain>                                api.<domain>
                 │                                           │
            CloudFront ── private S3 (web)            ALB (+ WAF) :443
                                                             │ dynamic host ports, ALB-only SG
                                              ┌──────────────┴───────────────┐
                                              │ EC2 t3.small, public subnet  │──► internet: Meta, MSG91,
                                              │ ECS: api, worker (bridge)    │    Anthropic, SES, SQS
                                              └──────────────┬───────────────┘
                                                             │ 5432, host SG only
                                                  RDS PostgreSQL (private subnets)
```

## Ingress decision

ECS on one EC2 host still needs a public HTTPS entry for the browser app and the Meta webhook.

| | (a) ALB | (b) CloudFront → instance | (c) Instance only (Elastic IP + proxy) |
|---|---|---|---|
| Approx. monthly cost | **~USD 27**: ALB hours ~17.5, LCUs ~2-3 at pilot traffic, 2 public IPv4 ~7.3 | ~USD 1-3 (requests and data; the instance's IP is paid in every option) | ~USD 0 extra |
| TLS | ACM, renewed by AWS | Viewer side ACM; **origin side needs its own certificate on the instance** (Let's Encrypt in a proxy container), or plain HTTP across the internet, which is unacceptable for health data | Certificate on the instance, renewed by you |
| Deploys | Rolling: the new task registers, passes `/health/ready`, then the old one drains (15 s) | CloudFront cannot follow ECS dynamic ports: a fixed port means stop-then-start (downtime) or a proxy that you switch by hand | Same as (b) |
| Health checks | Per task; failing tasks get no traffic; the circuit breaker rolls back | None per task: CloudFront keeps sending to a dead container | None |
| Instance replaced | ECS registers the new targets automatically | Elastic IP must move to the new instance (script), origin DNS must follow | Same as (b) |
| Exposure | Instance accepts only the ALB's security group | Instance open to CloudFront's prefix list; secret header checked by the proxy | Instance open to the internet on 443 |
| WAF | Attaches directly | Attaches to CloudFront (global WAF) | Not possible |
| Client IP | `X-Forwarded-For`, one hop (`TRUSTED_PROXY_HOPS=1`) | `CloudFront-Viewer-Address` | Socket address |
| Failure modes | ALB is multi-AZ and managed; the single host is the weak point (same in all options) | A second proxy layer to run and patch; certificate renewal on the box; deploy downtime | All of (b), plus direct attack surface and no WAF |

**Chosen: (a), the ALB.** It costs about USD 27 a month more than (b). In return:
- deploys have no downtime and roll back on their own;
- a broken task is taken out of traffic by its health check;
- certificates renew without anyone's attention;
- the instance is not reachable from the internet;
- the WAF attaches directly.

With one small host and patient data, removing the hand-run TLS and proxy layer is worth more than
the saving. Revisit (b) only if cost matters more than these properties for a very small customer.

## Egress: no NAT gateway

The API and worker call Meta, MSG91, Anthropic, SES and SQS, and customers' webhook receivers.
A NAT gateway would cost about USD 40-45 a month plus USD 0.056 per GB processed.

**Design:**
- The ECS host runs in a public subnet with a public IPv4 address. Its security group allows **no
  inbound** traffic except the ALB on the dynamic port range, and SSH is not open. Shell access is
  through SSM Session Manager.
- Containers use **bridge** networking, so they leave through the host's address. `awsvpc` tasks on
  EC2 get no public IP, so they would need a NAT gateway.
- RDS is in private subnets **with no route to the internet** at all.

**Endpoints:**
- Only the **S3 gateway endpoint**, which is free. ECR image layers and S3 traffic stay on the AWS
  network.
- **No interface endpoints** (ECR API, Secrets Manager, SQS, SES, Logs). At about USD 8-9 a month
  each across two AZs, five of them cost more than the traffic they would carry over the internet.
  All these calls use TLS and IAM signatures either way.

**Bridge mode and the metadata service.** In bridge mode a container could otherwise reach the
instance's metadata service and take the instance role. Two measures stop this:
1. IMDSv2 is required with a hop limit of 1, so the token response cannot cross the container
   bridge.
2. A systemd unit adds `iptables -I DOCKER-USER -i docker+ -d 169.254.169.254 -j DROP` on every
   boot.

Task roles come from the ECS agent (169.254.170.2), which stays reachable.

## Sizing and settings

| Item | Setting | Why |
|---|---|---|
| ECS host | t3.small, CPU credits **unlimited**, 30 GB gp3 encrypted, latest AL2023 ECS AMI | docs/CONTAINER.md measurements. API 512 MiB + worker 512 MiB, plus a second API task during a rolling deploy, fit in about 1.6 GiB. Unlimited so argon2 and report bursts are not throttled to the 20% baseline. Surplus credits are billed; Phase 7 alarms on them |
| ASG | min 1, max 2, ECS managed scaling | A second host starts only if a task cannot be placed (for example a deploy while memory is short) |
| api service | 1 task, 100/200 % rolling, circuit breaker with rollback, 60 s grace | |
| worker service | 1 task, same deploy settings | A second worker during a deploy is safe: jobs are idempotent (docs/WORKER.md) |
| Containers | read-only root file system, `/tmp` as tmpfs (64 MB, noexec), `initProcessEnabled`, `stopTimeout` 30, JSON logs to CloudWatch (non-blocking) | |
| RDS | db.t4g.small, PostgreSQL 17, 20 GB gp3 (autoscaling to 100), single-AZ, encrypted, `rds.force_ssl=1`, backups **14 days** (point-in-time restore), deletion protection, final snapshot, `prevent_destroy` | |
| Logs | 30 days in CloudWatch | |
| SQS | Exactly docs/WORKER.md: visibility 60 s, `maxReceiveCount` 8, DLQ retention 14 days, SSE, TLS-only policies | |

## Secrets

Terraform creates three empty secrets. Their **values are never in Terraform state or git**:

| Secret | JSON keys | Read by |
|---|---|---|
| `zyva/<customer>/app` | `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `ENCRYPTION_KEYS_PREVIOUS`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `ANTHROPIC_API_KEY` | api: all keys. worker: database URLs, session and encryption keys. dlq task: database URLs only |
| `zyva/<customer>/migrate` | `DATABASE_URL` (owner role) | migrate task |
| `zyva/<customer>/db-roles` | `OWNER_PASSWORD`, `APP_PASSWORD`, `SYSTEM_PASSWORD` | db-setup task |
| RDS-managed (`rds!db-…`) | `username`, `password` of the master user | db-setup task only. Created and rotated by RDS |

Every key must exist: an empty string is fine (`ENCRYPTION_KEYS_PREVIOUS`, `ANTHROPIC_API_KEY` when AI
is off), but a missing key stops the task from starting.

## Database TLS

`rds.force_ssl=1` refuses unencrypted connections. Each connection is configured as follows:

| Connection | URL setting | What it means |
|---|---|---|
| API and worker (`pg`) | `?sslmode=verify-full` | The images contain the RDS certificate bundle at `/etc/ssl/certs/rds-global-bundle.pem` (Dockerfile). `NODE_EXTRA_CA_CERTS` points Node at it, so the server certificate and host name are verified |
| Migrate task (Prisma CLI) | `?sslmode=require` | Encrypted. The Prisma schema engine does not read `NODE_EXTRA_CA_CERTS`, so the certificate is not verified |
| db-setup task (`psql`) | `PGSSLMODE=require` | Encrypted, not verified. The stock postgres image has no RDS bundle |

None of these has been tested against RDS yet (see "Not verified").

## First run

Prerequisites:
- Terraform 1.10 or later, the AWS CLI and Docker.
- An admin session in the target account.
- A domain whose DNS can be served by Route 53.

1. **State bucket** (once per account):
   ```bash
   cd infra/terraform/bootstrap
   terraform init && terraform apply -var state_bucket_name=zyva-tfstate-<account-id>
   ```
2. **Configure the environment:**
   ```bash
   cd ../envs/pilot
   cp backend.hcl.example backend.hcl            # state bucket name
   cp terraform.tfvars.example terraform.tfvars  # account, domain, repo; desired counts 0
   terraform init -backend-config=backend.hcl
   ```
   With `create_hosted_zone = true`:
   - first run `terraform apply -target=aws_route53_zone.this`;
   - set the `name_servers` output at the registrar;
   - wait for delegation before step 4, because certificate validation needs it.
3. **Registries, then images.** ECR tags are immutable; use the commit:
   ```bash
   terraform apply -target=module.ecr
   aws ecr get-login-password | docker login --username AWS --password-stdin <account>.dkr.ecr.ap-south-1.amazonaws.com
   SHA=$(git rev-parse --short=12 HEAD)
   docker build --target api     -t <api-repo-url>:$SHA     . && docker push <api-repo-url>:$SHA
   docker build --target migrate -t <migrate-repo-url>:$SHA . && docker push <migrate-repo-url>:$SHA
   ```
   Then set `image_tag = "<SHA>"` in `terraform.tfvars`.
4. **Everything else:** `terraform apply`.
   - It creates the database (about 10 minutes) and both certificates (validated through Route 53).
   - The services start with 0 tasks.
5. **Secret values.** Write each to a file in a private directory, put it, then delete the file.
   - Hex passwords need no URL encoding.
   - Create the `ENCRYPTION_KEY` with `openssl rand -base64 32` (docs/SECURITY_KEYS.md).

   ```bash
   umask 077
   OWNER=$(openssl rand -hex 24); APP=$(openssl rand -hex 24); SYS=$(openssl rand -hex 24)
   DB=$(terraform output -raw db_address)
   printf '{"OWNER_PASSWORD":"%s","APP_PASSWORD":"%s","SYSTEM_PASSWORD":"%s"}' "$OWNER" "$APP" "$SYS" > roles.json
   aws secretsmanager put-secret-value --secret-id zyva/pilot/db-roles --secret-string file://roles.json
   printf '{"DATABASE_URL":"postgresql://zyva_owner:%s@%s:5432/zyva_connect?schema=public&sslmode=require"}' "$OWNER" "$DB" > migrate.json
   aws secretsmanager put-secret-value --secret-id zyva/pilot/migrate --secret-string file://migrate.json
   # app.json: DATABASE_URL (zyva_app) and DATABASE_SYSTEM_URL (zyva_system), both with
   # ?schema=public&sslmode=verify-full, plus the other keys from the table above.
   aws secretsmanager put-secret-value --secret-id zyva/pilot/app --secret-string file://app.json
   rm -f roles.json migrate.json app.json; unset OWNER APP SYS
   ```
6. **Database roles** (runs `packages/database/sql/roles.sql` as the master user, then sets the three
   passwords):
   ```bash
   CLUSTER=$(terraform output -raw cluster_name)
   aws ecs run-task --cluster $CLUSTER --task-definition zyva-pilot-db-setup \
     --capacity-provider-strategy capacityProvider=zyva-pilot-ec2,weight=1
   ```
   Wait for exit code 0 (`aws ecs describe-tasks`). The output is in log group `/ecs/zyva-pilot/ops`,
   and the last line is `db-setup: roles and passwords are in place`. The task is safe to run again.
7. **Migrations:** the same command with `--task-definition zyva-pilot-migrate`. Check the exit code
   and `/ecs/zyva-pilot/migrate`.
8. **Start the services:** set `api_desired_count = 1` and `worker_desired_count = 1`, then run
   `terraform apply`. Check:
   - `curl -s https://api.<domain>/api/v1/health/ready` → `{"status":"ok"}`;
   - the worker logs `worker started`.
9. **Web app:** build and upload as in docs/DEPLOY_WEB.md, using the `web_bucket_name` and
   `web_distribution_id` outputs.
10. **SES:**
    - Check that the domain shows DKIM "verified" in the SES console.
    - Request production access:
      ```bash
      aws sesv2 put-account-details --production-access-enabled --mail-type TRANSACTIONAL \
        --website-url https://app.<domain> --contact-language EN \
        --use-case-description "Account emails (verification, password reset, invitations) and consented patient messages for clinics; bounces and complaints are suppressed automatically."
      ```
    - Until AWS grants it, SES sends only to verified addresses.
    - Confirm the SNS email subscription if `alerts_email` is set.
    - Each clinic's own campaign sender address must be a verified SES identity too.
11. **GitHub** (used by Phase 6):
    - Create the environments `production` (required reviewers) and `production-infra` (required
      reviewers, deployment branch rule `main` only).
    - Store the role ARNs from the outputs as repository variables. They are not secrets.

## Day-to-day

- **Deploy** (Phase 6 automates this):
  1. push the images;
  2. run the migrate task;
  3. register new task definition revisions from the latest one with the new image;
  4. update the services.

  Terraform ignores the services' `task_definition` after creation, so the pipeline and Terraform
  do not fight. A task definition change made in Terraform (environment, limits) takes effect at
  the next pipeline deploy.
- **DLQ:** `aws ecs run-task … --task-definition zyva-pilot-dlq` lists dead jobs. For redrive:
  `--overrides '{"containerOverrides":[{"name":"dlq","command":["node","dist/dlq.js","redrive"]}]}'`.
- **Shell on the host:** `aws ssm start-session --target <instance-id>`.
- **AMI updates.** A new ECS AMI shows as a launch-template change in `plan`. The running instance is
  not replaced until you refresh the ASG, which causes downtime on one host. Do it in the
  maintenance window, or briefly raise the ASG to 2 first.
- **WAF:**
  - The managed rules start in `count` mode. Read the sampled requests for a week, then set
    `waf_mode = "block"`.
  - The rate rule (6,000 requests per IP per 5 minutes) blocks from day one.
  - The body-size rule is permanently in count mode, because CSV imports are larger than 8 KB.

## GitHub OIDC

| Role | Trusted subjects | Can do |
|---|---|---|
| `zyva-pilot-github-deploy` | `repo:<repo>:ref:refs/heads/main`, `repo:<repo>:environment:production` | Push to the two ECR repositories; register task definitions; update and describe the cluster's services; run **only** the migrate task, **only** in this cluster; pass only this stack's task roles, only to ECS; read the migrate logs; write the web bucket; invalidate the web distribution |
| `zyva-pilot-github-terraform-plan` | `main`, pull requests | `ReadOnlyAccess`, plus the state lock file |
| `zyva-pilot-github-terraform-apply` | `environment:production-infra` only | `AdministratorAccess` (Terraform creates IAM roles). Protected by the environment's reviewers and branch rule |

Audience `sts.amazonaws.com`. There are no static AWS keys anywhere.

## Monthly cost estimate (ap-south-1, USD)

These are **approximate on-demand list prices, recalled rather than read from the AWS price list in
this session**. Confirm them in the AWS Pricing Calculator before quoting a customer. Taxes and
message fees (SES per email, MSG91, Meta) are excluded.

| Item | t3.small design | With t3.medium |
|---|---|---|
| EC2 t3.small (730 h) | ~16.5 | ~33 |
| CPU surplus credits (unlimited mode) | 0 at the pilot's load; about 0.05 per vCPU-hour above baseline | same |
| EBS 30 GB gp3 | ~2.7 | ~2.7 |
| RDS db.t4g.small single-AZ + 20 GB gp3 (backups up to the DB size are free) | ~38-40 | ~38-40 |
| ALB (hours + LCUs) | ~20 | ~20 |
| Public IPv4: EC2 1 + ALB 2 | ~11 | ~11 |
| WAF: web ACL + 4 rules + requests | ~9-10 | ~9-10 |
| Secrets Manager (3 + RDS's own) | ~1.6 | ~1.6 |
| CloudWatch Logs (a few GB) | ~2-4 | ~2-4 |
| Route 53 zone + queries | ~1 | ~1 |
| CloudFront, S3, SQS, ECR, SNS | ~1-3 (mostly free tier) | ~1-3 |
| **Total** | **~USD 105-120 a month** | **~USD 120-135 a month** |

- **t3.small versus t3.medium.** t3.small, because the measured peaks (API 374 MB, worker about
  200 MB) fit 512 MiB limits with room for a rolling deploy. Move to t3.medium when:
  - a second API task is needed;
  - memory alarms fire;
  - deploys fail for lack of memory.
- **Biggest savings:**
  - a 1-year RDS reservation, about 30-35% off RDS;
  - a Compute Savings Plan for the instance;
  - dropping the WAF, which saves about 10 but is not recommended;
  - option (b) above, which saves about 27.

## Checks

Run from `infra/terraform` (Terraform 1.10+; written and checked with 1.17.3 and AWS provider 6.75.0):

```bash
terraform fmt -recursive -check
cd envs/pilot && terraform init -backend=false && terraform validate && terraform test
cd ../../bootstrap && terraform init -backend=false && terraform validate
```

`terraform test` runs two offline suites, neither of which touches AWS:
- `tests/offline.tftest.hcl` applies the whole environment against a **mocked** AWS provider. It
  evaluates every expression with values: `for_each` keys, indexes, task definition JSON and module
  wiring.
- `tests/plan.tftest.hcl` runs a **plan with the real provider**, dummy credentials and overridden
  data sources. The provider renders the IAM policy documents and runs its own plan-time checks.

## Not verified

- **`terraform plan` and `apply` against an AWS account.** This machine has no AWS credentials. The
  offline tests prove the configuration is consistent, not that AWS accepts every resource. Examples:
  - service quotas;
  - PostgreSQL 17 and the parameter values on db.t4g.small;
  - SES production access;
  - certificate validation.
- **Runtime behaviour:**
  - the ECS host joining the cluster;
  - the IMDS block from containers;
  - the read-only root file system with the app;
  - TLS to RDS with `verify-full`;
  - the db-setup and migrate tasks;
  - the ALB health check passing.
- **The Dockerfile change** (the RDS certificate bundle). Docker is not available on this machine.
- **Prices**, which are approximate as stated above.
