# First customer environment. Every resource comes from ../../modules; this file only wires them.
# Order of the first apply and the manual steps between: docs/TERRAFORM.md.

locals {
  name        = "zyva-${var.customer}"
  app_domain  = "app.${var.domain}"
  api_domain  = "api.${var.domain}"
  web_origin  = "https://${local.app_domain}"
  api_origin  = "https://${local.api_domain}"
  repo_root   = "${path.module}/../../../.."
  secret_path = "zyva/${var.customer}"
  state_key   = "zyva/pilot/terraform.tfstate" # must match versions.tf
}

# ---- DNS ----

data "aws_route53_zone" "existing" {
  count        = var.create_hosted_zone ? 0 : 1
  name         = var.domain
  private_zone = false
}

resource "aws_route53_zone" "this" {
  count = var.create_hosted_zone ? 1 : 0
  name  = var.domain
}

locals {
  zone_id = var.create_hosted_zone ? aws_route53_zone.this[0].zone_id : data.aws_route53_zone.existing[0].zone_id
}

# ---- Modules ----

module "network" {
  source = "../../modules/network"
  name   = local.name
  region = var.region
}

module "ecr" {
  source = "../../modules/ecr"
  name   = local.name
}

module "queues" {
  source = "../../modules/queues"
  name   = local.name
}

module "secrets" {
  source = "../../modules/secrets"
  name   = local.secret_path
  secrets = {
    app        = "API and worker. JSON keys: DATABASE_URL, DATABASE_SYSTEM_URL, SESSION_SECRET, ENCRYPTION_KEY, ENCRYPTION_KEYS_PREVIOUS, META_APP_SECRET, META_WEBHOOK_VERIFY_TOKEN, ANTHROPIC_API_KEY"
    migrate    = "Migrate task. JSON key: DATABASE_URL (owner role)"
    "db-roles" = "db-setup task. JSON keys: OWNER_PASSWORD, APP_PASSWORD, SYSTEM_PASSWORD"
  }
}

module "database" {
  source     = "../../modules/database"
  name       = local.name
  vpc_id     = module.network.vpc_id
  subnet_ids = module.network.private_subnet_ids
}

module "attachments" {
  source = "../../modules/private-bucket"
  name   = "${local.name}-attachments-${var.aws_account_id}"
}

module "email" {
  source             = "../../modules/email"
  name               = local.name
  region             = var.region
  domain             = var.domain
  zone_id            = local.zone_id
  manage_dmarc       = var.manage_dmarc
  dmarc_report_email = var.dmarc_report_email
  notification_email = var.alerts_email
}

module "ingress" {
  source            = "../../modules/ingress"
  name              = local.name
  vpc_id            = module.network.vpc_id
  vpc_cidr_block    = module.network.vpc_cidr_block
  public_subnet_ids = module.network.public_subnet_ids
  api_domain        = local.api_domain
  zone_id           = local.zone_id
  enable_waf        = var.enable_waf
  waf_mode          = var.waf_mode
}

module "web" {
  source = "../../modules/web"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }
  name                         = local.name
  bucket_name                  = "${local.name}-web-${var.aws_account_id}"
  app_domain                   = local.app_domain
  api_origin                   = local.api_origin
  zone_id                      = local.zone_id
  viewer_request_function_path = "${local.repo_root}/infra/cloudfront/web-viewer-request.js"
}

module "compute" {
  source = "../../modules/compute"
  # The api service needs the target group attached to a listener before it can be created.
  depends_on = [module.ingress]

  name              = local.name
  region            = var.region
  vpc_id            = module.network.vpc_id
  public_subnet_ids = module.network.public_subnet_ids
  instance_type     = var.instance_type

  alb_security_group_id = module.ingress.security_group_id
  target_group_arn      = module.ingress.target_group_arn

  db_security_group_id = module.database.security_group_id
  db_address           = module.database.address
  db_port              = module.database.port
  db_name              = module.database.database_name
  db_master_secret_arn = module.database.master_secret_arn

  app_secret_arn      = module.secrets.arns["app"]
  migrate_secret_arn  = module.secrets.arns["migrate"]
  db_roles_secret_arn = module.secrets.arns["db-roles"]

  jobs_queue_url = module.queues.jobs_queue_url
  jobs_queue_arn = module.queues.jobs_queue_arn
  dlq_url        = module.queues.dlq_url
  dlq_arn        = module.queues.dlq_arn

  ses_configuration_set_arn = module.email.configuration_set_arn

  api_repository_url     = module.ecr.repository_urls["api"]
  migrate_repository_url = module.ecr.repository_urls["migrate"]
  image_tag              = var.image_tag
  roles_sql              = file("${local.repo_root}/packages/database/sql/roles.sql")

  web_origin           = local.web_origin
  email_from           = "no-reply@${var.domain}"
  api_desired_count    = var.api_desired_count
  worker_desired_count = var.worker_desired_count
}

module "github_oidc" {
  source          = "../../modules/github-oidc"
  name            = local.name
  region          = var.region
  create_provider = var.create_github_oidc_provider
  repository      = var.github_repository

  ecr_repository_arns   = values(module.ecr.repository_arns)
  cluster_name          = module.compute.cluster_name
  cluster_arn           = module.compute.cluster_arn
  migrate_task_family   = module.compute.task_definition_families["migrate"]
  pass_role_arns        = module.compute.pass_role_arns
  migrate_log_group_arn = module.compute.log_group_arns["migrate"]
  web_bucket_arn        = module.web.bucket_arn
  distribution_arn      = module.web.distribution_arn
  state_bucket_name     = var.state_bucket_name
  state_key             = local.state_key
}
