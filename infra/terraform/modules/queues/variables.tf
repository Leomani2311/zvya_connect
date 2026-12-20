variable "name" {
  type = string
}

variable "visibility_timeout_seconds" {
  description = "Must equal the worker's JOBS_VISIBILITY_SECONDS."
  type        = number
  default     = 60
}

variable "max_receive_count" {
  description = "Receives before a message moves to the DLQ. Must equal the worker's JOBS_MAX_RECEIVE_COUNT."
  type        = number
  default     = 8
}
