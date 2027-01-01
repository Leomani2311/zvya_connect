# The web app: a private S3 bucket served by CloudFront through Origin Access Control.
# This is docs/DEPLOY_WEB.md in Terraform: the viewer-request function, the two response headers
# policies (strict, and embeddable for /capture*), 404 handling, and the certificate in us-east-1.

terraform {
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      configuration_aliases = [aws.us_east_1]
    }
  }
}

data "aws_caller_identity" "current" {}

module "bucket" {
  source                       = "../private-bucket"
  name                         = var.bucket_name
  noncurrent_version_days      = 30
  extra_policy_statements_json = data.aws_iam_policy_document.cloudfront_read.json
}

data "aws_iam_policy_document" "cloudfront_read" {
  statement {
    sid       = "CloudFrontReadOnly"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["arn:aws:s3:::${var.bucket_name}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = ["arn:aws:cloudfront::${data.aws_caller_identity.current.account_id}:distribution/${aws_cloudfront_distribution.this.id}"]
    }
  }
}

# ---- Certificate (CloudFront requires us-east-1) ----

resource "aws_acm_certificate" "app" {
  provider          = aws.us_east_1
  domain_name       = var.app_domain
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

# Keyed by the (static) domain name, so the record set is known at plan time.
resource "aws_route53_record" "app_validation" {
  for_each        = toset([var.app_domain])
  zone_id         = var.zone_id
  name            = one([for o in aws_acm_certificate.app.domain_validation_options : o.resource_record_name if o.domain_name == each.key])
  type            = one([for o in aws_acm_certificate.app.domain_validation_options : o.resource_record_type if o.domain_name == each.key])
  records         = [one([for o in aws_acm_certificate.app.domain_validation_options : o.resource_record_value if o.domain_name == each.key])]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "app" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.app.arn
  validation_record_fqdns = [for r in aws_route53_record.app_validation : r.fqdn]
}

# ---- CloudFront ----

resource "aws_cloudfront_origin_access_control" "this" {
  name                              = var.bucket_name
  description                       = "Web app bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_function" "viewer_request" {
  name    = "${var.name}-web-viewer-request"
  runtime = "cloudfront-js-2.0"
  comment = "Maps page URLs to the static export's files; redirects old links"
  publish = true
  code    = file(var.viewer_request_function_path)
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

locals {
  csp_common = join("; ", [
    "default-src 'self'",
    # Cashfree's checkout script (Plan & billing), its API calls, frames and the redirect to its
    # payment page. Check in Cashfree's sandbox after any change: see docs/DEPLOY_WEB.md.
    "script-src 'self' 'unsafe-inline' https://sdk.cashfree.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' ${var.api_origin} https://sdk.cashfree.com https://api.cashfree.com https://sandbox.cashfree.com",
    "frame-src https://*.cashfree.com",
    "base-uri 'self'",
    "form-action 'self' https://*.cashfree.com",
    "object-src 'none'",
    "upgrade-insecure-requests",
  ])
  header_policies = {
    strict     = { frame_ancestors = "'none'", deny_framing = true }
    embeddable = { frame_ancestors = "https:", deny_framing = false }
  }
}

resource "aws_cloudfront_response_headers_policy" "this" {
  for_each = local.header_policies
  name     = "${var.name}-web-${each.key}"
  comment  = each.key == "strict" ? "Every page except the enquiry form" : "/capture*: may be framed by clinic websites"

  security_headers_config {
    content_security_policy {
      content_security_policy = "${local.csp_common}; frame-ancestors ${each.value.frame_ancestors}"
      override                = true
    }
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = var.hsts_preload
      override                   = true
    }
    content_type_options {
      override = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
    dynamic "frame_options" {
      for_each = each.value.deny_framing ? [1] : []
      content {
        frame_option = "DENY"
        override     = true
      }
    }
  }

  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
      override = true
    }
    items {
      header   = "Cross-Origin-Opener-Policy"
      value    = "same-origin"
      override = true
    }
  }
}

resource "aws_cloudfront_distribution" "this" {
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  price_class     = var.price_class
  aliases         = [var.app_domain]
  comment         = "${var.name} web app"

  origin {
    origin_id                = "web-bucket"
    domain_name              = module.bucket.regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.this.id
  }

  default_cache_behavior {
    target_origin_id           = "web-bucket"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.this["strict"].id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer_request.arn
    }
  }

  # Hashed assets are requested by their exact file name: no URL mapping needed.
  ordered_cache_behavior {
    path_pattern               = "/_next/static/*"
    target_origin_id           = "web-bucket"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.this["strict"].id
  }

  ordered_cache_behavior {
    path_pattern               = "/capture*"
    target_origin_id           = "web-bucket"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.this["embeddable"].id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer_request.arn
    }
  }

  # S3 answers 403 for a missing key (no ListBucket permission, deliberately) or 404.
  dynamic "custom_error_response" {
    for_each = [403, 404]
    content {
      error_code            = custom_error_response.value
      response_code         = 404
      response_page_path    = "/404.html"
      error_caching_min_ttl = 10
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.app.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "app" {
  for_each = toset(["A", "AAAA"])
  zone_id  = var.zone_id
  name     = var.app_domain
  type     = each.key
  alias {
    name                   = aws_cloudfront_distribution.this.domain_name
    zone_id                = aws_cloudfront_distribution.this.hosted_zone_id
    evaluate_target_health = false
  }
}
