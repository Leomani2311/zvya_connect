# Offline PLAN with the real AWS provider (not mocked): the provider renders the IAM policy
# documents and runs its own plan-time checks (ECS container definitions, WAF rules, ARNs), but
# makes no AWS calls. The credentials below are dummies, and every data source that would call an
# AWS API is overridden. Nothing is created; this is not a substitute for `terraform plan` against
# the account.

provider "aws" {
  region                      = "ap-south-1"
  access_key                  = "offline-test-not-a-key"
  secret_key                  = "offline-test-not-a-secret"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

provider "aws" {
  alias                       = "us_east_1"
  region                      = "us-east-1"
  access_key                  = "offline-test-not-a-key"
  secret_key                  = "offline-test-not-a-secret"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

override_data {
  target = data.aws_route53_zone.existing
  values = { zone_id = "Z0123456789EXAMPLE" }
}
override_data {
  target = module.network.data.aws_availability_zones.available
  values = { names = ["ap-south-1a", "ap-south-1b", "ap-south-1c"] }
}
override_data {
  target = module.compute.data.aws_ssm_parameter.ecs_ami
  values = { value = "ami-0123456789abcdef0" }
}
override_data {
  target = module.compute.data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}
override_data {
  target = module.github_oidc.data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}
override_data {
  target = module.email.data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}
override_data {
  target = module.web.data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}
override_data {
  target = module.web.data.aws_cloudfront_cache_policy.optimized
  values = { id = "658327ea-f89d-4fab-a63d-7e88639e58f6" }
}

variables {
  aws_account_id    = "123456789012"
  domain            = "example.com"
  github_repository = "example-org/zyva-connect"
  state_bucket_name = "zyva-tfstate-123456789012"
  image_tag         = "abc123def456"
}

run "plans_with_real_provider_offline" {
  command = plan

  assert {
    condition     = output.api_url == "https://api.example.com/api/v1"
    error_message = "API URL"
  }
}
