# Offline check of the whole pilot configuration: `terraform test` (from envs/pilot, after
# `terraform init -backend=false`). The AWS providers are MOCKED: nothing is created and no
# credentials are needed. It catches what `terraform validate` cannot: every expression evaluated
# with values (for_each keys, indexes, jsonencode of the task definitions, module wiring).
# It proves nothing about how AWS will accept the resources; that needs `terraform plan`.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-south-1a", "ap-south-1b", "ap-south-1c"] }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-0123456789abcdef0" }
  }
  mock_data "aws_route53_zone" {
    defaults = { zone_id = "Z0123456789EXAMPLE" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_db_instance" {
    defaults = {
      address            = "zyva-pilot.abc123.ap-south-1.rds.amazonaws.com"
      port               = 5432
      master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:ap-south-1:123456789012:secret:rds!db-1", kms_key_id = "", secret_status = "active" }]
    }
  }
  mock_resource "aws_sesv2_email_identity" {
    defaults = {
      dkim_signing_attributes = {
        current_signing_key_length    = "RSA_2048_BIT"
        domain_signing_private_key    = ""
        domain_signing_selector       = ""
        last_key_generation_timestamp = ""
        next_signing_key_length       = "RSA_2048_BIT"
        signing_attributes_origin     = "AWS_SES"
        status                        = "PENDING"
        tokens                        = ["token1", "token2", "token3"]
      }
    }
  }
  # The provider checks ARN syntax even when mocked: give the ARNs it validates a real shape.
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-south-1:123456789012:zyva-pilot-ses-events" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/zyva-pilot-api/0123456789abcdef" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:targetgroup/zyva-pilot-api/0123456789abcdef" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:ap-south-1:123456789012:regional/webacl/zyva-pilot-api/0123" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:function/zyva-pilot-web-viewer-request" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/zyva-pilot-mock" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::123456789012:instance-profile/zyva-pilot-ecs-instance" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_autoscaling_group" {
    defaults = { arn = "arn:aws:autoscaling:ap-south-1:123456789012:autoScalingGroup:0000:autoScalingGroupName/zyva-pilot-ecs" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:ap-south-1:123456789012:cluster/zyva-pilot" }
  }
  mock_resource "aws_ecs_capacity_provider" {
    defaults = { arn = "arn:aws:ecs:ap-south-1:123456789012:capacity-provider/zyva-pilot-ec2" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-south-1:123456789012:task-definition/zyva-pilot-mock:1" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-south-1:123456789012:log-group:/ecs/zyva-pilot/mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zyva-pilot-mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:ap-south-1:123456789012:zyva-pilot-mock" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:ap-south-1:123456789012:secret:zyva/pilot/mock" }
  }
  mock_resource "aws_sesv2_configuration_set" {
    defaults = { arn = "arn:aws:ses:ap-south-1:123456789012:configuration-set/zyva-pilot" }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:distribution/E0000000000000" }
  }
  mock_resource "aws_launch_template" {
    defaults = { id = "lt-0123456789abcdef0" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { repository_url = "123456789012.dkr.ecr.ap-south-1.amazonaws.com/zyva-pilot/repo" }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
}

override_resource {
  target = module.ingress.aws_acm_certificate.api
  values = {
    arn                       = "arn:aws:acm:ap-south-1:123456789012:certificate/api"
    domain_validation_options = [{ domain_name = "api.example.com", resource_record_name = "_x1.api.example.com.", resource_record_type = "CNAME", resource_record_value = "_y1.acm-validations.aws." }]
  }
}

override_resource {
  target = module.web.aws_acm_certificate.app
  values = {
    arn                       = "arn:aws:acm:us-east-1:123456789012:certificate/app"
    domain_validation_options = [{ domain_name = "app.example.com", resource_record_name = "_x2.app.example.com.", resource_record_type = "CNAME", resource_record_value = "_y2.acm-validations.aws." }]
  }
}

variables {
  aws_account_id    = "123456789012"
  domain            = "example.com"
  github_repository = "example-org/zyva-connect"
  state_bucket_name = "zyva-tfstate-123456789012"
  image_tag         = "abc123def456"
}

run "pilot_applies_with_mocked_aws" {
  command = apply

  assert {
    condition     = output.api_url == "https://api.example.com/api/v1"
    error_message = "API URL"
  }
  assert {
    condition     = output.app_url == "https://app.example.com"
    error_message = "App URL"
  }
  assert {
    condition     = length(output.public_subnet_ids) == 2
    error_message = "Two public subnets (the ALB needs two AZs)"
  }
  assert {
    condition     = output.task_definition_families.migrate == "zyva-pilot-migrate" && output.task_definition_families.db_setup == "zyva-pilot-db-setup"
    error_message = "One-off task families"
  }
  assert {
    condition     = output.secret_names["db-roles"] == "zyva/pilot/db-roles" && output.secret_names["app"] == "zyva/pilot/app"
    error_message = "Secret names"
  }
}

run "first_apply_starts_no_tasks" {
  command = apply
  variables {
    api_desired_count    = 0
    worker_desired_count = 0
    enable_waf           = false
    create_hosted_zone   = true
  }
  assert {
    condition     = output.cluster_name == "zyva-pilot"
    error_message = "Cluster name"
  }
}
