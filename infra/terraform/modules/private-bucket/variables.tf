variable "name" {
  description = "Globally unique bucket name."
  type        = string
}

variable "noncurrent_version_days" {
  description = "Days to keep overwritten or deleted object versions (rollback window)."
  type        = number
  default     = 30
}

variable "extra_policy_statements_json" {
  description = "An IAM policy document (JSON) merged into the bucket policy, or null."
  type        = string
  default     = null
}
