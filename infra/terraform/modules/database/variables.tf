variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_ids" {
  description = "Private subnets in two AZs."
  type        = list(string)
}

variable "engine_version" {
  description = "Major version; RDS applies minor upgrades in the maintenance window."
  type        = string
  default     = "17"
}

variable "parameter_group_family" {
  description = "Must match engine_version."
  type        = string
  default     = "postgres17"
}

variable "instance_class" {
  type    = string
  default = "db.t4g.small"
}

variable "allocated_storage_gb" {
  type    = number
  default = 20
}

variable "max_allocated_storage_gb" {
  description = "Storage autoscaling ceiling; set equal to allocated_storage_gb to turn autoscaling off."
  type        = number
  default     = 100
}

variable "database_name" {
  type    = string
  default = "zyva_connect"
}

variable "master_username" {
  type    = string
  default = "zyva_admin"
}

variable "backup_retention_days" {
  description = "Automated backups and point-in-time restore window."
  type        = number
  default     = 14
}

variable "backup_window" {
  description = "UTC. 20:00-21:00 UTC is 01:30-02:30 IST."
  type        = string
  default     = "20:00-21:00"
}

variable "maintenance_window" {
  description = "UTC, must not overlap the backup window. Sunday 03:30-04:30 IST."
  type        = string
  default     = "sat:22:00-sat:23:00"
}

variable "performance_insights" {
  description = "Off by default: check availability for the instance class in the region before turning on."
  type        = bool
  default     = false
}
