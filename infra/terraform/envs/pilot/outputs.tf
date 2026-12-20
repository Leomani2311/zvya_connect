output "app_url" {
  value = "https://app.${var.domain}"
}

output "api_url" {
  value = "https://api.${var.domain}/api/v1"
}

output "name_servers" {
  description = "Set these at the registrar when create_hosted_zone = true."
  value       = var.create_hosted_zone ? aws_route53_zone.this[0].name_servers : []
}

output "ecr_repository_urls" {
  value = module.ecr.repository_urls
}

output "cluster_name" {
  value = module.compute.cluster_name
}

output "task_definition_families" {
  value = module.compute.task_definition_families
}

output "log_group_names" {
  value = module.compute.log_group_names
}

output "public_subnet_ids" {
  value = module.network.public_subnet_ids
}

output "db_address" {
  value = module.database.address
}

output "db_master_secret_arn" {
  value = module.database.master_secret_arn
}

output "secret_names" {
  value = module.secrets.names
}

output "jobs_queue_url" {
  value = module.queues.jobs_queue_url
}

output "dlq_url" {
  value = module.queues.dlq_url
}

output "web_bucket_name" {
  value = module.web.bucket_name
}

output "web_distribution_id" {
  value = module.web.distribution_id
}

output "attachments_bucket_name" {
  value = module.attachments.id
}

output "ses_events_topic_arn" {
  value = module.email.events_topic_arn
}

output "github_deploy_role_arn" {
  value = module.github_oidc.deploy_role_arn
}

output "github_terraform_plan_role_arn" {
  value = module.github_oidc.terraform_plan_role_arn
}

output "github_terraform_apply_role_arn" {
  value = module.github_oidc.terraform_apply_role_arn
}
