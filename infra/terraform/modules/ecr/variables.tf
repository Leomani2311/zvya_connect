variable "name" {
  description = "Repository prefix, for example zyva-pilot (gives zyva-pilot/api, zyva-pilot/migrate)."
  type        = string
}

variable "repositories" {
  type    = list(string)
  default = ["api", "migrate"]
}

variable "keep_images" {
  type    = number
  default = 30
}
