# ECS on EC2: one t3.small host (Auto Scaling group of 1, may grow to `max_instances` when a task
# cannot be placed), the api and worker services, and one-off task definitions for migrations,
# database role setup and DLQ administration.
#
# Networking: bridge mode with dynamic host ports. Containers share the host's public IP for
# outbound calls (no NAT gateway, docs/TERRAFORM.md). Inbound, the host admits only the load balancer.
# Containers cannot read the instance role from the metadata service: IMDSv2 only with a hop limit
# of 1, plus an iptables rule (user data) dropping container traffic to 169.254.169.254. Tasks get
# their own roles from the ECS agent (169.254.170.2), which stays reachable.

data "aws_caller_identity" "current" {}

data "aws_ssm_parameter" "ecs_ami" {
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  api_image  = "${var.api_repository_url}:${var.image_tag}"
  migrate    = "${var.migrate_repository_url}:${var.image_tag}"
  log_groups = toset(["api", "worker", "migrate", "ops"])

  # Same image for api, worker and dlq; settings that are not secret.
  base_environment = [
    { name = "NODE_ENV", value = "production" },
    { name = "AWS_REGION", value = var.region },
    { name = "WEB_ORIGIN", value = var.web_origin },
    { name = "EMAIL_FROM", value = var.email_from },
    { name = "ENCRYPTION_KEY_ID", value = var.encryption_key_id },
    { name = "LOG_FORMAT", value = "json" },
    { name = "DEMO_LOGIN_ENABLED", value = "false" },
    # RDS certificate bundle baked into the image (Dockerfile), so `sslmode=verify-full` works.
    { name = "NODE_EXTRA_CA_CERTS", value = "/etc/ssl/certs/rds-global-bundle.pem" },
  ]
  queue_environment = [
    { name = "QUEUE_DRIVER", value = "sqs" },
    { name = "JOBS_QUEUE_URL", value = var.jobs_queue_url },
    { name = "JOBS_DLQ_URL", value = var.dlq_url },
    { name = "JOBS_VISIBILITY_SECONDS", value = tostring(var.jobs_visibility_seconds) },
    { name = "JOBS_MAX_RECEIVE_COUNT", value = tostring(var.jobs_max_receive_count) },
  ]

  # Keys of the `app` secret each container receives (least privilege per container).
  api_secret_keys    = ["DATABASE_URL", "DATABASE_SYSTEM_URL", "SESSION_SECRET", "ENCRYPTION_KEY", "ENCRYPTION_KEYS_PREVIOUS", "META_APP_SECRET", "META_WEBHOOK_VERIFY_TOKEN", "ANTHROPIC_API_KEY"]
  worker_secret_keys = ["DATABASE_URL", "DATABASE_SYSTEM_URL", "SESSION_SECRET", "ENCRYPTION_KEY", "ENCRYPTION_KEYS_PREVIOUS"]
  dlq_secret_keys    = ["DATABASE_URL", "DATABASE_SYSTEM_URL"]

  linux_parameters = {
    initProcessEnabled = true # tini as PID 1: signals reach Node, zombies are reaped
    tmpfs              = [{ containerPath = "/tmp", size = 64, mountOptions = ["noexec", "nosuid", "nodev"] }]
  }
  log_options = {
    for g in local.log_groups : g => {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this[g].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = g
        "mode"                  = "non-blocking"
        "max-buffer-size"       = "4m"
      }
    }
  }
}

# ---- Logs ----

resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.log_groups
  name              = "/ecs/${var.name}/${each.key}"
  retention_in_days = var.log_retention_days
}

# ---- Cluster and capacity ----

resource "aws_ecs_cluster" "this" {
  name = var.name
  setting {
    name  = "containerInsights"
    value = var.container_insights ? "enabled" : "disabled"
  }
}

resource "aws_security_group" "host" {
  name        = "${var.name}-ecs-host"
  description = "ECS host: inbound only from the load balancer; outbound to the internet (providers, AWS APIs)"
  vpc_id      = var.vpc_id
  tags        = { Name = "${var.name}-ecs-host" }
}

resource "aws_vpc_security_group_ingress_rule" "host_from_alb" {
  security_group_id            = aws_security_group.host.id
  description                  = "ECS dynamic host ports from the ALB"
  ip_protocol                  = "tcp"
  from_port                    = 32768
  to_port                      = 65535
  referenced_security_group_id = var.alb_security_group_id
}

resource "aws_vpc_security_group_egress_rule" "host_all" {
  security_group_id = aws_security_group.host.id
  description       = "Meta, MSG91, Anthropic, webhook receivers, AWS APIs, RDS"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_host" {
  security_group_id            = var.db_security_group_id
  description                  = "PostgreSQL from the ECS host"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.host.id
}

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "instance" {
  name               = "${var.name}-ecs-instance"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

# The ECS agent's permissions, plus Session Manager for shell access without SSH or an open port.
resource "aws_iam_role_policy_attachment" "instance" {
  for_each = toset([
    "arn:aws:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role",
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.instance.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "instance" {
  name = "${var.name}-ecs-instance"
  role = aws_iam_role.instance.name
}

resource "aws_launch_template" "host" {
  name_prefix   = "${var.name}-ecs-"
  image_id      = var.ami_id != "" ? var.ami_id : nonsensitive(data.aws_ssm_parameter.ecs_ami.value)
  instance_type = var.instance_type

  iam_instance_profile {
    arn = aws_iam_instance_profile.instance.arn
  }

  network_interfaces {
    associate_public_ip_address = true
    security_groups             = [aws_security_group.host.id]
    delete_on_termination       = true
  }

  # Deliberate: "unlimited" so argon2 and report bursts are not throttled to the 20% baseline.
  # Surplus credits are billed; Phase 7 alarms on CPUSurplusCreditsCharged.
  credit_specification {
    cpu_credits = var.cpu_credits
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.root_volume_gb
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  monitoring {
    enabled = false
  }

  user_data = base64encode(<<-EOT
    #!/bin/bash
    set -euo pipefail
    cat >> /etc/ecs/ecs.config <<'CONFIG'
    ECS_CLUSTER=${var.name}
    ECS_ENABLE_TASK_IAM_ROLE=true
    ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=false
    ECS_CONTAINER_STOP_TIMEOUT=30s
    CONFIG

    # Bridge-mode containers must not reach the instance metadata service (the instance role).
    # A unit, so the rule comes back after every reboot.
    cat > /etc/systemd/system/zyva-block-imds.service <<'UNIT'
    [Unit]
    Description=Block container access to the EC2 instance metadata service
    After=docker.service
    Requires=docker.service
    [Service]
    Type=oneshot
    RemainAfterExit=yes
    ExecStart=/bin/sh -c 'iptables -N DOCKER-USER 2>/dev/null || true; iptables -C DOCKER-USER -i docker+ -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -I DOCKER-USER 1 -i docker+ -d 169.254.169.254/32 -j DROP'
    [Install]
    WantedBy=multi-user.target
    UNIT
    systemctl daemon-reload
    systemctl enable zyva-block-imds.service
    systemctl start --no-block zyva-block-imds.service
  EOT
  )

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "${var.name}-ecs-host" }
  }
  tag_specifications {
    resource_type = "volume"
    tags          = { Name = "${var.name}-ecs-host" }
  }
}

resource "aws_autoscaling_group" "host" {
  name_prefix           = "${var.name}-ecs-"
  min_size              = 1
  max_size              = var.max_instances
  vpc_zone_identifier   = var.public_subnet_ids
  health_check_type     = "EC2"
  protect_from_scale_in = false

  launch_template {
    id      = aws_launch_template.host.id
    version = "$Latest"
  }

  tag {
    key                 = "AmazonECSManaged"
    value               = "true"
    propagate_at_launch = true
  }

  lifecycle {
    # ECS managed scaling owns the desired capacity.
    ignore_changes = [desired_capacity]
  }
}

resource "aws_ecs_capacity_provider" "this" {
  name = "${var.name}-ec2"
  auto_scaling_group_provider {
    auto_scaling_group_arn         = aws_autoscaling_group.host.arn
    managed_termination_protection = "DISABLED"
    managed_draining               = "ENABLED"
    managed_scaling {
      status                    = "ENABLED"
      target_capacity           = 100
      minimum_scaling_step_size = 1
      maximum_scaling_step_size = 1
    }
  }
}

resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name       = aws_ecs_cluster.this.name
  capacity_providers = [aws_ecs_capacity_provider.this.name]
  default_capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.this.name
    weight            = 1
  }
}

# ---- IAM: execution role (pull images, read secrets, write logs) ----

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${var.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "execution_secrets" {
  statement {
    sid       = "ReadTaskSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.app_secret_arn, var.migrate_secret_arn, var.db_roles_secret_arn, var.db_master_secret_arn]
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  name   = "read-task-secrets"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_secrets.json
}

# ---- IAM: task roles (what the code may call) ----

resource "aws_iam_role" "task" {
  for_each           = toset(["api", "worker", "dlq", "migrate", "db-setup"])
  name               = "${var.name}-task-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

# api, migrate and db-setup call no AWS API: their roles have no policies. The API only writes to
# the outbox table; the worker publishes and sends.

data "aws_iam_policy_document" "worker" {
  statement {
    sid = "JobQueue"
    actions = [
      "sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes",
    ]
    resources = [var.jobs_queue_arn]
  }
  statement {
    sid     = "SendEmail"
    actions = ["ses:SendEmail"]
    resources = [
      "arn:aws:ses:${var.region}:${local.account_id}:identity/*",
      var.ses_configuration_set_arn,
    ]
  }
}

resource "aws_iam_role_policy" "worker" {
  name   = "worker"
  role   = aws_iam_role.task["worker"].id
  policy = data.aws_iam_policy_document.worker.json
}

data "aws_iam_policy_document" "dlq" {
  statement {
    sid = "InspectAndRedrive"
    actions = [
      "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes",
      "sqs:StartMessageMoveTask", "sqs:ListMessageMoveTasks",
    ]
    resources = [var.dlq_arn]
  }
  statement {
    sid       = "RedriveDestination"
    actions   = ["sqs:SendMessage", "sqs:GetQueueAttributes"]
    resources = [var.jobs_queue_arn]
  }
}

resource "aws_iam_role_policy" "dlq" {
  name   = "dlq-admin"
  role   = aws_iam_role.task["dlq"].id
  policy = data.aws_iam_policy_document.dlq.json
}

# ---- Task definitions ----

resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name}-api"
  requires_compatibilities = ["EC2"]
  network_mode             = "bridge"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["api"].arn
  container_definitions = jsonencode([{
    name                   = "api"
    image                  = local.api_image
    essential              = true
    cpu                    = 512
    memory                 = 512
    stopTimeout            = 30
    readonlyRootFilesystem = var.read_only_root_filesystem
    portMappings           = [{ containerPort = 4000, hostPort = 0, protocol = "tcp" }]
    environment = concat(local.base_environment, [
      { name = "API_PORT", value = "4000" },
      { name = "TRUSTED_PROXY_HOPS", value = "1" },
    ])
    secrets          = [for k in local.api_secret_keys : { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }]
    linuxParameters  = local.linux_parameters
    logConfiguration = local.log_options["api"]
    healthCheck = {
      command     = ["CMD", "node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval    = 15
      timeout     = 5
      retries     = 3
      startPeriod = 30
    }
  }])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name}-worker"
  requires_compatibilities = ["EC2"]
  network_mode             = "bridge"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["worker"].arn
  container_definitions = jsonencode([{
    name                   = "worker"
    image                  = local.api_image
    command                = ["node", "dist/worker.js"]
    essential              = true
    cpu                    = 256
    memory                 = 512
    stopTimeout            = 30
    readonlyRootFilesystem = var.read_only_root_filesystem
    environment = concat(local.base_environment, local.queue_environment, [
      { name = "JOBS_CONCURRENCY", value = tostring(var.jobs_concurrency) },
    ])
    secrets          = [for k in local.worker_secret_keys : { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }]
    linuxParameters  = local.linux_parameters
    logConfiguration = local.log_options["worker"]
    healthCheck = {
      command     = ["CMD", "node", "-e", "const s=require('fs').statSync(require('os').tmpdir()+'/zyva-worker-alive');process.exit(Date.now()-s.mtimeMs<60000?0:1)"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 60
    }
  }])
}

# One-off: `aws ecs run-task` before each deploy (Phase 6). Owner role, never the runtime role.
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${var.name}-migrate"
  requires_compatibilities = ["EC2"]
  network_mode             = "bridge"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["migrate"].arn
  container_definitions = jsonencode([{
    name             = "migrate"
    image            = local.migrate
    essential        = true
    memory           = 512
    environment      = [{ name = "NODE_EXTRA_CA_CERTS", value = "/etc/ssl/certs/rds-global-bundle.pem" }]
    secrets          = [{ name = "DATABASE_URL", valueFrom = "${var.migrate_secret_arn}:DATABASE_URL::" }]
    logConfiguration = local.log_options["migrate"]
  }])
}

# One-off, operator-run: `node dist/dlq.js list` (default) or override the command with `redrive`.
resource "aws_ecs_task_definition" "dlq" {
  family                   = "${var.name}-dlq"
  requires_compatibilities = ["EC2"]
  network_mode             = "bridge"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["dlq"].arn
  container_definitions = jsonencode([{
    name                   = "dlq"
    image                  = local.api_image
    command                = ["node", "dist/dlq.js", "list", "10"]
    essential              = true
    memory                 = 256
    readonlyRootFilesystem = var.read_only_root_filesystem
    environment            = concat(local.base_environment, local.queue_environment)
    secrets                = [for k in local.dlq_secret_keys : { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }]
    linuxParameters        = local.linux_parameters
    logConfiguration       = local.log_options["ops"]
  }])
}

# One-off, first run and after roles.sql changes: creates the owner, runtime and system roles
# (packages/database/sql/roles.sql) as the RDS master user, then sets their passwords from the
# `db-roles` secret. The passwords travel only as task secrets and psql variables on stdin.
resource "aws_ecs_task_definition" "db_setup" {
  family                   = "${var.name}-db-setup"
  requires_compatibilities = ["EC2"]
  network_mode             = "bridge"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["db-setup"].arn
  container_definitions = jsonencode([{
    name      = "db-setup"
    image     = var.psql_image
    essential = true
    memory    = 256
    environment = [
      { name = "PGHOST", value = var.db_address },
      { name = "PGPORT", value = tostring(var.db_port) },
      { name = "PGDATABASE", value = var.db_name },
      # psql in this image has no RDS CA bundle: TLS is required (rds.force_ssl), not verified.
      { name = "PGSSLMODE", value = "require" },
      { name = "ROLES_SQL", value = var.roles_sql },
    ]
    secrets = [
      { name = "PGUSER", valueFrom = "${var.db_master_secret_arn}:username::" },
      { name = "PGPASSWORD", valueFrom = "${var.db_master_secret_arn}:password::" },
      { name = "OWNER_PASSWORD", valueFrom = "${var.db_roles_secret_arn}:OWNER_PASSWORD::" },
      { name = "APP_PASSWORD", valueFrom = "${var.db_roles_secret_arn}:APP_PASSWORD::" },
      { name = "SYSTEM_PASSWORD", valueFrom = "${var.db_roles_secret_arn}:SYSTEM_PASSWORD::" },
    ]
    entryPoint = ["/bin/sh", "-c"]
    command = [<<-EOT
      set -eu
      printf '%s' "$ROLES_SQL" > /tmp/roles.sql
      psql -v ON_ERROR_STOP=1 -v owner=zyva_owner -v app=zyva_app -f /tmp/roles.sql
      printf '%s\n' "ALTER ROLE zyva_owner PASSWORD :'owner_pw';" "ALTER ROLE zyva_app PASSWORD :'app_pw';" "ALTER ROLE zyva_system PASSWORD :'system_pw';" \
        | psql -q -v ON_ERROR_STOP=1 -v owner_pw="$OWNER_PASSWORD" -v app_pw="$APP_PASSWORD" -v system_pw="$SYSTEM_PASSWORD"
      rm -f /tmp/roles.sql
      echo "db-setup: roles and passwords are in place"
    EOT
    ]
    logConfiguration = local.log_options["ops"]
  }])
}

# ---- Services ----
# The deploy pipeline (Phase 6) registers a new task definition revision with the new image and
# updates the service, so Terraform ignores `task_definition` after creation. A change made here to
# a task definition (environment, limits) takes effect at the next pipeline deploy, which starts
# from the latest revision.

resource "aws_ecs_service" "api" {
  name                               = "api"
  cluster                            = aws_ecs_cluster.this.id
  task_definition                    = aws_ecs_task_definition.api.arn
  desired_count                      = var.api_desired_count
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 60
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.this.name
    weight            = 1
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  load_balancer {
    target_group_arn = var.target_group_arn
    container_name   = "api"
    container_port   = 4000
  }

  ordered_placement_strategy {
    type  = "binpack"
    field = "memory"
  }

  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_ecs_cluster_capacity_providers.this]
}

resource "aws_ecs_service" "worker" {
  name                               = "worker"
  cluster                            = aws_ecs_cluster.this.id
  task_definition                    = aws_ecs_task_definition.worker.arn
  desired_count                      = var.worker_desired_count
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.this.name
    weight            = 1
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  ordered_placement_strategy {
    type  = "binpack"
    field = "memory"
  }

  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_ecs_cluster_capacity_providers.this]
}
