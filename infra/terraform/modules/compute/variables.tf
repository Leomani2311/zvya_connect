variable "name" {
  description = "Cluster name and resource prefix, for example zyva-pilot."
  type        = string
}

variable "region" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

# ---- Host ----

variable "instance_type" {
  description = "t3.small per the Phase 3 memory measurements (docs/CONTAINER.md); t3.medium when a second API task is needed."
  type        = string
  default     = "t3.small"
}

variable "cpu_credits" {
  description = "\"unlimited\" (bursts never throttled, surplus billed) or \"standard\"."
  type        = string
  default     = "unlimited"
  validation {
    condition     = contains(["unlimited", "standard"], var.cpu_credits)
    error_message = "cpu_credits must be unlimited or standard."
  }
}

variable "max_instances" {
  description = "Ceiling for ECS managed scaling when a task cannot be placed (normally 1 host runs)."
  type        = number
  default     = 2
}

variable "root_volume_gb" {
  type    = number
  default = 30
}

variable "ami_id" {
  description = "Pin an ECS-optimized AMI; empty = the latest Amazon Linux 2023 ECS AMI (SSM parameter)."
  type        = string
  default     = ""
}

variable "container_insights" {
  type    = bool
  default = false
}

variable "log_retention_days" {
  type    = number
  default = 30
}

# ---- Wiring ----

variable "alb_security_group_id" {
  type = string
}

variable "target_group_arn" {
  type = string
}

variable "db_security_group_id" {
  type = string
}

variable "db_address" {
  type = string
}

variable "db_port" {
  type    = number
  default = 5432
}

variable "db_name" {
  type = string
}

variable "db_master_secret_arn" {
  type = string
}

variable "app_secret_arn" {
  type = string
}

variable "migrate_secret_arn" {
  type = string
}

variable "db_roles_secret_arn" {
  type = string
}

variable "jobs_queue_url" {
  type = string
}

variable "jobs_queue_arn" {
  type = string
}

variable "dlq_url" {
  type = string
}

variable "dlq_arn" {
  type = string
}

variable "ses_configuration_set_arn" {
  type = string
}

# ---- Images and settings ----

variable "api_repository_url" {
  type = string
}

variable "migrate_repository_url" {
  type = string
}

variable "image_tag" {
  description = "Commit SHA of the images for the first task definitions. Later deploys come from the pipeline."
  type        = string
}

variable "psql_image" {
  description = "Image with psql for the db-setup task. Pin by digest for production."
  type        = string
  default     = "public.ecr.aws/docker/library/postgres:17-alpine"
}

variable "roles_sql" {
  description = "Contents of packages/database/sql/roles.sql."
  type        = string
}

variable "web_origin" {
  type = string
}

variable "email_from" {
  type = string
}

variable "encryption_key_id" {
  description = "ENCRYPTION_KEY_ID (docs/SECURITY_KEYS.md). Not secret."
  type        = string
  default     = "k1"
}

variable "read_only_root_filesystem" {
  description = "Containers get a writable /tmp (tmpfs) only."
  type        = bool
  default     = true
}

variable "api_desired_count" {
  type    = number
  default = 1
}

variable "worker_desired_count" {
  type    = number
  default = 1
}

variable "jobs_concurrency" {
  type    = number
  default = 4
}

variable "jobs_visibility_seconds" {
  type    = number
  default = 60
}

variable "jobs_max_receive_count" {
  type    = number
  default = 8
}
