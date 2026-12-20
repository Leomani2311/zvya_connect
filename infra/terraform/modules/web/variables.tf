variable "name" {
  type = string
}

variable "bucket_name" {
  description = "Globally unique, for example zyva-web-pilot-<account-id>."
  type        = string
}

variable "app_domain" {
  description = "For example app.example.com. Must be a sibling of the API host (docs/DEPLOY_WEB.md)."
  type        = string
}

variable "api_origin" {
  description = "For the CSP connect-src, for example https://api.example.com."
  type        = string
}

variable "zone_id" {
  type = string
}

variable "viewer_request_function_path" {
  description = "Path to infra/cloudfront/web-viewer-request.js."
  type        = string
}

variable "price_class" {
  description = "PriceClass_200 includes the India edge locations; PriceClass_100 does not."
  type        = string
  default     = "PriceClass_200"
}

variable "hsts_preload" {
  description = "Add `preload` to HSTS only once every subdomain is HTTPS-only for good, then submit to hstspreload.org."
  type        = bool
  default     = false
}
