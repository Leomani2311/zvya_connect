variable "name" {
  type = string
}

variable "region" {
  type = string
}

variable "domain" {
  description = "The sending domain, for example example.com (EMAIL_FROM is no-reply@<domain>)."
  type        = string
}

variable "zone_id" {
  type = string
}

variable "mail_from_subdomain" {
  type    = string
  default = "mail"
}

variable "manage_dmarc" {
  description = "Create _dmarc.<domain>. Leave false if the domain already publishes DMARC."
  type        = bool
  default     = true
}

variable "dmarc_policy" {
  description = "Start with \"none\", move to \"quarantine\" once the reports show only SES and known senders."
  type        = string
  default     = "none"
  validation {
    condition     = contains(["none", "quarantine", "reject"], var.dmarc_policy)
    error_message = "dmarc_policy must be none, quarantine or reject."
  }
}

variable "dmarc_report_email" {
  description = "Mailbox for DMARC aggregate reports, or empty for none."
  type        = string
  default     = ""
}

variable "notification_email" {
  description = "Receives bounce and complaint events (SNS email subscription), or empty for none."
  type        = string
  default     = ""
}
