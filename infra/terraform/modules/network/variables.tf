variable "name" {
  description = "Name prefix, for example zyva-pilot."
  type        = string
}

variable "region" {
  type = string
}

variable "cidr_block" {
  type    = string
  default = "10.20.0.0/16"
}
