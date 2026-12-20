variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "vpc_cidr_block" {
  type = string
}

variable "public_subnet_ids" {
  description = "Two public subnets in different AZs (an ALB requires two)."
  type        = list(string)
}

variable "api_domain" {
  description = "For example api.example.com."
  type        = string
}

variable "zone_id" {
  description = "Route 53 hosted zone for the domain."
  type        = string
}

variable "deletion_protection" {
  type    = bool
  default = true
}

variable "enable_waf" {
  type    = bool
  default = true
}

variable "waf_mode" {
  description = "\"count\" (log only) or \"block\" for the managed rule groups. The rate rule always blocks."
  type        = string
  default     = "count"
  validation {
    condition     = contains(["count", "block"], var.waf_mode)
    error_message = "waf_mode must be \"count\" or \"block\"."
  }
}

variable "waf_rate_limit_per_5_minutes" {
  description = "Requests per client IP per 5 minutes before the WAF blocks it. Above the API's own limit."
  type        = number
  default     = 6000
}
