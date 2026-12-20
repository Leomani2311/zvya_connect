# Secrets Manager entries WITHOUT values. Terraform creates the containers and their ARNs; the values
# are put in once with the AWS CLI (docs/TERRAFORM.md, "Secrets"), so they never enter Terraform
# state or the repository. The RDS master password is not here: RDS creates and rotates its own
# secret (`manage_master_user_password`).
#
# Each secret is one JSON object; ECS reads single keys with `<arn>:<KEY>::`. A key that is missing
# from the JSON stops the task from starting, which is the intended failure.

resource "aws_secretsmanager_secret" "this" {
  for_each                = var.secrets
  name                    = "${var.name}/${each.key}"
  description             = each.value
  recovery_window_in_days = 7
}
