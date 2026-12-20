variable "name" {
  type = string
}

variable "region" {
  type = string
}

variable "create_provider" {
  description = "Only one GitHub OIDC provider may exist per account: false if another stack made it."
  type        = bool
  default     = true
}

variable "repository" {
  description = "owner/name on GitHub."
  type        = string
}

variable "branch" {
  type    = string
  default = "main"
}

variable "deploy_environment" {
  description = "GitHub environment of the deploy jobs (manual approval for production, Phase 6)."
  type        = string
  default     = "production"
}

variable "infra_environment" {
  description = "GitHub environment of terraform apply. Give it required reviewers and a main-only branch rule."
  type        = string
  default     = "production-infra"
}

variable "ecr_repository_arns" {
  type = list(string)
}

variable "cluster_name" {
  type = string
}

variable "cluster_arn" {
  type = string
}

variable "migrate_task_family" {
  type = string
}

variable "pass_role_arns" {
  type = list(string)
}

variable "migrate_log_group_arn" {
  type = string
}

variable "web_bucket_arn" {
  type = string
}

variable "distribution_arn" {
  type = string
}

variable "state_bucket_name" {
  type = string
}

variable "state_key" {
  type = string
}
