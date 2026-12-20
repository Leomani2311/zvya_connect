variable "name" {
  description = "Path prefix, for example zyva/pilot."
  type        = string
}

variable "secrets" {
  description = "Secret name => description (the description lists the JSON keys it must hold)."
  type        = map(string)
}
