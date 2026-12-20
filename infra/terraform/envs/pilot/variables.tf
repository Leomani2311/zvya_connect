variable "aws_account_id" {
  description = "Terraform refuses to run against any other account."
  type        = string
}

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "customer" {
  description = "Short name of the first customer; used in names and tags."
  type        = string
  default     = "pilot"
}

variable "domain" {
  description = "Registrable domain, for example example.com. app.<domain> and api.<domain> are created."
  type        = string
}

variable "create_hosted_zone" {
  description = "true: create the Route 53 zone (then point the registrar at its name servers). false: use an existing zone."
  type        = bool
  default     = false
}

variable "image_tag" {
  description = "Commit SHA of images already pushed to ECR, used for the first task definitions."
  type        = string
}

variable "instance_type" {
  type    = string
  default = "t3.small"
}

variable "github_repository" {
  description = "owner/name"
  type        = string
}

variable "create_github_oidc_provider" {
  type    = bool
  default = true
}

variable "state_bucket_name" {
  description = "Same bucket as in backend.hcl (the plan role needs it)."
  type        = string
}

variable "enable_waf" {
  type    = bool
  default = true
}

variable "waf_mode" {
  type    = string
  default = "count"
}

variable "alerts_email" {
  description = "Receives SES bounce/complaint events; Phase 7 alarms will use it too. Empty for none."
  type        = string
  default     = ""
}

variable "dmarc_report_email" {
  type    = string
  default = ""
}

variable "manage_dmarc" {
  type    = bool
  default = true
}

variable "api_desired_count" {
  description = "0 for the very first apply, before images and secrets exist (docs/TERRAFORM.md)."
  type        = number
  default     = 1
}

variable "worker_desired_count" {
  type    = number
  default = 1
}
