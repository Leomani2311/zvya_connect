output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "cluster_arn" {
  value = aws_ecs_cluster.this.arn
}

output "service_names" {
  value = { api = aws_ecs_service.api.name, worker = aws_ecs_service.worker.name }
}

output "task_definition_families" {
  value = {
    api      = aws_ecs_task_definition.api.family
    worker   = aws_ecs_task_definition.worker.family
    migrate  = aws_ecs_task_definition.migrate.family
    dlq      = aws_ecs_task_definition.dlq.family
    db_setup = aws_ecs_task_definition.db_setup.family
  }
}

output "pass_role_arns" {
  description = "Roles a deploy may hand to ECS (execution and task roles)."
  value       = concat([aws_iam_role.execution.arn], [for r in aws_iam_role.task : r.arn])
}

output "log_group_arns" {
  value = { for k, g in aws_cloudwatch_log_group.this : k => g.arn }
}

output "log_group_names" {
  value = { for k, g in aws_cloudwatch_log_group.this : k => g.name }
}

output "host_security_group_id" {
  value = aws_security_group.host.id
}

output "autoscaling_group_name" {
  value = aws_autoscaling_group.host.name
}
